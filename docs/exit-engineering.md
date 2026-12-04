# Exit engineering, part 1: structure trail and time stop (variant V08a)

The course's exits are fixed R targets: Plan #1 (breakeven at 2R, target 3R), Plan #2 and the opposing-zone target,
with an optional technical trail ([architecture.md](architecture.md), "Entries and exits (T23)"). The strategy
alignment plan (section 8) lists exit engineering as a later variant (V08): does trailing the stop behind market
structure, or closing a trade that has gone nowhere, change expectancy? This page covers two of its three exits. The
third, partial targets, changes the bracket's one-cancels-other handling and is a separate task (V08b, issue #148):
see "Part 2: partial target (variant V08b)" at the end of this page.

Both exits are **research variants, not course rules**. The course material says nothing about either. Both are off
by default, and a run or an engine without them behaves exactly as before (the same normalised config, config hash,
parameter hash, ledger, order calls and decisions; tests pin each of these).

## The rules

### Structure trail (`trailMode: "structure"`)

After the entry fills, on each poll of the open orders (every closed LTF bar):

1. Take the LTF bars that have closed. A bar still forming is never read.
2. Find the newest **confirmed swing pivot** whose pivot bar opened at or after the fill: a swing low for a long, a
   swing high for a short. The pivot is the one the trend uses (`trend.getPivots`, spec section 7): `pivotLen` bars
   on each side, strictly beyond the bars on its left and not beyond the bars on its right, so a flat bottom is one
   pivot. It is confirmed only once the `pivotLen` bars after it have closed.
3. The candidate stop is that pivot minus the stop buffer for a long (plus it for a short), rounded away from price
   to the tick: the same buffer as the initial stop, `max(stopBufferTicks x tick, stopBufferAtr x ATR)`, with the ATR
   of the closed LTF bars.
4. `exits.nextStop` decides, as it does for every stop move: the stop moves only toward profit, never to or past the
   current price, never closer to it than `minStopDistanceTicks`, and never back. The edit is an `editStopOrder` on
   the resting reduce_only stop; a failed edit leaves the old stop resting and the next poll retries.

### Time stop (`timeStopBars`, an integer; 0 or missing is off)

1. The count starts when the engine records the entry fill (when it places the stop and target).
2. On each poll, the time stop is due once `timeStopBars` closed LTF bars have opened at or after that time.
3. When it is due, the engine sends one **reduce_only market order** for the open position, labelled `<uid>|tstop`.
   It can only reduce the position: it never opens, adds to or reverses one. No stop is moved on that poll.
4. When the exchange accepts it, the bracket is finished (its signal is never traded again, as for any finished
   bracket) and an entry remainder still resting is cancelled. When the position then reads flat, the stop and target
   are cancelled and the instrument is free. Otherwise the bracket waits in state `closing` with its reduce_only stop
   and target still resting, so whatever is left stays protected; the next poll that sees the position flat cancels
   them. Nothing of the bracket is left to fill afterwards.

Edge cases, each with a test in `__tests__/engine.exits.v08a.unit.test.js`:

| Case | What happens |
|---|---|
| The stop or target fills before the poll that finds the time stop due | The fill finishes the bracket (one-cancels-other) and no close is sent |
| The stop or target fills after the close was sent | The bracket ends flat; the reduce_only close finds nothing to reduce; the rest is cancelled |
| The close is rejected | Nothing changes: the stop and target keep resting and the next poll sends it again |
| The close fills only in part | The rest stays protected by the resting legs. Once `bracketReleaseGraceMs` (15 s) has passed, the rest is closed at market with the engine's existing flatten (`closeOpenPosition`, which cancels the legs first) |
| The position is flat or unknown when it is due | Nothing is sent; the existing reconcile finishes the bracket |
| A restart with a position open | The new process adopts the bracket and counts from the first poll that sees its legs, so the time stop comes late, never early |
| A cancel fails after the close | The instrument is held (state `cleanup`) and the next poll cancels again |

## Parameters

| Parameter | Value | Source |
|---|---|---|
| `trailMode` | `off` (default); `structure` turns the structure trail on | An existing setting with a new value. `technical` and `structure` are two values of one key, so the two trails cannot be on together |
| Structure trail timeframe | the LTF (15 minutes on the daily preset) | Research default: the timeframe the zone was found on, the stop sits on, and the engine polls on |
| `pivotLen` | 2 (unchanged) | Spec section 7: "A pivot needs 2 bars on each side (`pivot_len = 2`)". The spec itself marks it a research default with low confidence. The trail reuses the trend's setting; changing `pivotLen` changes both |
| Pivots counted | only those whose pivot bar opened at or after the fill | Research default: a swing before the entry belongs to the zone being traded, and the technical trail also counts only what happens after the fill |
| Stop buffer | `stopBufferTicks` 2, `stopBufferAtr` 0.1 (unchanged) | The initial stop's buffer (spec section 11.2, item 19), itself a research default |
| `timeStopBars` | 0 or missing (off); **96** in the runs below | Research default, fixed before any run and not swept. See below |
| Time stop timeframe | the LTF | Research default: the timeframe the engine polls on |

**Why 96.** No source gives a holding limit, so the value comes from the holding time Plan #1 implies for a trade
with no edge, not from any result. Model price as a random walk with no drift and a per-bar standard deviation
`s`, and the trade as starting at 0 with the stop at `-a` (1R) and the target at `+b` (3R). The expected time to
reach either one is `a x b / s^2`: the expected exit time `f(x)` from a start `x` solves `(s^2 / 2) f''(x) = -1`
with `f(-a) = f(b) = 0`, so `f(x) = (x + a)(b - x) / s^2`, and `f(0) = a b / s^2`. With R equal to `k` per-bar
standard deviations, that is `3 k^2` bars (the breakeven move at 2R only shortens it). `k` was not measured, because
measuring it means reading the research data before the run; for `k` from 1 to 4 the expected holding time is 3 to
48 LTF bars. 96 bars is twice the top of that range, so the time stop cuts mainly trades that have lasted far longer
than the plan implies for a trade with no edge. On the daily preset 96 bars of 15 minutes is also exactly one bar of
the daily HTF, the slowest timeframe the trade was chosen on. On another preset 96 LTF bars is a different length of
time; only the daily preset is run here.

## How the exits work together

- **With the plan's breakeven move.** Both are candidates on each poll, and `exits.nextStop` takes the more
  protective one that passes its checks. A swing low above the entry beats breakeven; one below loses to it.
- **With the technical trail.** One setting, `trailMode`, so only one trail runs.
- **Time stop and stop moves.** The time stop is checked first. On the poll it fires, no stop is moved; after it is
  sent, the bracket is finished and no stop is moved again.
- **Both on.** The structure trail moves the stop until the time stop is due; whichever exit fills first ends the
  trade.
- **Legacy exit rules.** `exitRules: "legacy"` with either exit is refused (`exits.assertExitRules`): the legacy
  paths do not implement them, and a setting that is silently ignored is worse than a refusal.
- **Both engine paths.** The exits act on the order side only (`TradeManager`), which `TradingLogic` uses.
  `StrategyEngine` decides entries and validates the settings; it builds the same brackets as `TradingLogic` with
  each exit on and off (tested).

## The trade log

A time-stop close is reported as **`time_stop`**: its fill carries the `|tstop` label (`src/backtest/tradelog.js`). A
remainder closed by the flatten after a partial fill reads `market_flatten`, because the last exit fill is the
flatten's.

A structure-trail exit is reported as **`trail_stop`**, as a technical-trail exit is. The trade log reads only the
broker ledger and the order calls, and an `editStopOrder` call carries no reason. Within one run there is no
ambiguity: `trailMode` is a single run setting, so in a `structure` run every `trail_stop` is a structure-trail stop.
A value of its own would need the trade log to be given the run's config (an edit to `report.js`), and it would drop
those exits out of the baselines report's warning about moved stops (`baselines.js` counts `breakeven_stop` and
`trail_stop`). This task changes no harness file other than the trade log's exit reasons.

## Limits

- **Stop trigger price.** Live, Deribit stops trigger on the mark price (`Deribit.placeOrder` sends
  `trigger: "mark_price"`); the simulated broker triggers on 1-minute trade-price bars. A trailed stop sits closer to
  price than the planned stop, so this difference matters more for it.
- **Fills.** In the replay the time-stop close fills at the next 1-minute bar's open with the configured slippage and
  the taker fee. Live, it is a market order.
- **Memory only.** The fill time and the best price seen are kept in memory. After a restart the time stop counts
  from the first poll and the trail counts pivots from then (the late, safe side).
- **One timeframe.** Pivots and the bar count use the LTF only.
- **Not swept.** One value of `timeStopBars` and the spec's `pivotLen` are run. Nothing is tuned.
- **Taker entries and fees (issue #179).** Entries sent as stop-market orders fill as taker, so fees can be a large
  share of R on tight stops. The exits do not change how entries are sent; the results give R before and after costs.
- **Risk limits (task T24).** The engine's drawdown halt, loss-streak pause and daily loss limit apply in every run.
  A halt stops new entries for the rest of the run, so the four runs can stop trading at different times.

## Pre-registered runs

Fixed on 2026-12-03, before the first real-data run with this code. Nothing here changes after a result is seen.

- **Instrument and data:** BTC-PERPETUAL, the fetched 1-minute bars (`data/deribit/BTC-PERPETUAL/1/manifest.json`) and
  funding (`data/deribit/BTC-PERPETUAL/funding.csv`).
- **Range:** 2019-05-01 to 2025-12-01, the research period of the time-series momentum benchmark
  ([benchmark-tsmom.md](benchmark-tsmom.md)), ending at the holdout boundary. The daily preset's warm-up needs 1-minute
  data from 2019-01-27 08:00 UTC; the data starts on 2018-08-14, so the warm-up does not move the start.
- **Preset and costs:** the daily preset (HTF 1D, ITF 60, LTF 15), default broker costs (no `broker` key), funding
  from the fetched history, 1 BTC starting equity.
- **Baseline.** No zone-baseline config or trial was on `master` when this was written (issue #61, the as-is baseline
  report, is still open), so the baseline is "every rule switch at its spec value": the config below with no other
  key. Family `zone-baseline`. Checked again on 2026-12-03 after merging `master` at 3180696, before any run: the
  ledger now holds `zone-baseline` trials from T21's scoring comparison (`eval/trials/t21-odds-enhancers.jsonl`,
  2025-03-01 to 2025-06-01, no funding file). Their `scoringRules: "spec"` runs use the same rule settings as this
  baseline (every switch at its spec value); only the range and the funding file differ. No config for the
  research period exists, so the baseline below stands.
- **Exactly four configurations**, run in this order, one trial each:

| Run id | Family | Extra keys |
|---|---|---|
| `v08a-baseline` | `zone-baseline` | none (both exits off) |
| `v08a-structure` | `v08-exit-engineering` | `"trailMode": "structure"` |
| `v08a-timestop` | `v08-exit-engineering` | `"timeStopBars": 96` |
| `v08a-both` | `v08-exit-engineering` | `"trailMode": "structure", "timeStopBars": 96` |

The common config:

```json
{
  "family": "zone-baseline",
  "purpose": "V08a paired baseline: every rule switch at its spec value, both V08a exits off",
  "instrument": "BTC-PERPETUAL",
  "data": {"manifest": "data/deribit/BTC-PERPETUAL/1/manifest.json"},
  "fundingHistory": "data/deribit/BTC-PERPETUAL/funding.csv",
  "from": "2019-05-01",
  "to": "2025-12-01",
  "timeframes": "daily",
  "startingEquityBTC": 1
}
```

```bash
node --max-old-space-size=12000 scripts/backtest/run.js --config v08a-baseline.json --run-id v08a-baseline
node --max-old-space-size=12000 scripts/backtest/report.js runs/v08a-baseline
```

**Run-time cap and fallback.** Added on 2026-12-03, still before any run. A zone run's cost per bar grows with the
length of the run (issue #134): measured on 2026-12-03 on one machine, not reproduced by CI, one year of the zone rules
on BTC-PERPETUAL with the daily preset (2024-12-01 to 2025-12-01) took 159 s, and the primary range is 6.6 years.
So:

- Each of the four runs on the primary range has a wall-clock cap of 6 hours. A run that passes it is stopped. It
  stays in the ledger as an abandoned trial (a `started` record with no `finished`), and the PR names it.
- If any primary run is stopped at the cap, the PR reports the **fallback range 2024-12-01 to 2025-12-01** for all four
  configurations instead: four more trials, the same families and keys, only `from` and `to` changed. A follow-up
  issue for the primary range is filed with "Depends on: #134".
- **What one year cannot show.** One year is one stretch of market conditions. A trail and a time stop act
  differently in a trend than in a range, and in calm markets than in volatile ones, so an effect seen in one year may
  not hold in another. One year also gives fewer trades, so the interval is wider and the smallest edge the count can
  prove is larger: a variant can look better or worse by chance. The fallback answers "did the exit change trades in
  this year", not "is the exit better".

**Change of range (2026-12-03, 09:40 UTC, before any result existed).** The result runs are the one-year range
**2024-12-01 to 2025-12-01** (the range of the merged breadth run, PR #157), the same four configurations, the same
settings otherwise. The full range moves to issue #188 (V08c), which depends on #134.

- Why: the four full-range runs started at 07:29 to 07:30 UTC were killed at about 09:27 UTC by a 2-hour limit on
  background commands in the tool that ran them, after replaying about 2.1 of 3.6 million 1-minute bars. None of
  them wrote a result. At the speed they had reached, a full run was projected at about 5 hours, because the cost
  per bar grows with the length of the run (issue #134).
- The switch was decided on run time alone. No trade list, metric or report of these configurations existed. What
  had been seen is the runs' log: each of the four hit the engine's drawdown halt (`maxDrawdownPct` 0.15, task T24,
  [risk-limits.md](risk-limits.md)) in June 2019. That halt is the engine's default and applies to the one-year runs
  too.
- The four full-range trials stay in the ledger as abandoned (a `started` record and nothing after):
  `tr_2c48d6cf8f3069bb` (baseline), `tr_b35dcac26243a428` (structure trail), `tr_ea764d7bf2b65dc2` (time stop),
  `tr_f352ac78d2edf096` (both).
- What one year and one market regime cannot show: see "What one year cannot show" above. In short, the one-year
  runs say whether the exits changed the trades in that year, not whether an exit is better in general.

| Run id | Family | Extra keys |
|---|---|---|
| `v08a-1y-baseline` | `zone-baseline` | none (both exits off) |
| `v08a-1y-structure` | `v08-exit-engineering` | `"trailMode": "structure"` |
| `v08a-1y-timestop` | `v08-exit-engineering` | `"timeStopBars": 96` |
| `v08a-1y-both` | `v08-exit-engineering` | `"trailMode": "structure", "timeStopBars": 96` |

Each config is the common config above with `"from": "2024-12-01"` and `"to": "2025-12-01"`.

**What is reported**, side by side for the four runs: the trade count; exits by reason; expectancy in R with its 95%
weekly block-bootstrap interval; mean R before costs and fees in R beside the net figure, and how many entries
filled as taker (issue #179: when price is already inside the zone the engine sends the entry as a stop-market
order, so many entries pay the taker fee, and with tight stops the fees are a large share of R); mean winner and mean
loser in R; time in trade (mean and median holding minutes); and the smallest edge the count can tell from zero (the
report's `min_detectable_edge_r`). Three variant runs
against one baseline are three looks at the same data: a difference that clears one 95% interval by a small margin
is weaker evidence than it appears. The comparison can show whether an exit changed the trade mix and expectancy on
this sample; it cannot show that a variant is better out of sample, because the four runs share the same entries,
period and data.

## Results (one year, 2024-12-01 to 2025-12-01)

Run on 2026-12-03 at commit 6e24b49, one trial each in `eval/trials/v08a-structure-trail-time-stop.jsonl`, reports
from `npm run backtest:report` (seed 1, 10,000 bootstrap draws), risk events from each run's log. Measured on one
machine, not reproduced by CI. The run manifests say `git.dirty: true` only because the run appends to the tracked
ledger file; the trial records themselves show a clean tree at 6e24b49.

**Every configuration lost money and was halted.** The engine's risk limits (task T24, [risk-limits.md](risk-limits.md))
run inside every backtest and the run config cannot switch them off. Each run stopped trading at the 15% drawdown
halt, long before the end of the year, so a "one-year" figure here is the figure up to the halt, and the runs that
halt at different dates cover different periods.

| | Both off (baseline) | Structure trail | Time stop (96) | Both on |
|---|---|---|---|---|
| Trial | `tr_0de27b061c779981` | `tr_63785e625793c509` | `tr_53cbd44384f194be` | `tr_72f4e8cb45d5a088` |
| Family | `zone-baseline` | `v08-exit-engineering` | `v08-exit-engineering` | `v08-exit-engineering` |
| Ledger sha256 | `54e92c38…` | `4af066a5…` | `54e92c38…`, byte-identical to the baseline | `4af066a5…`, byte-identical to the structure trail |
| Halt | drawdown 15.51% (limit 15%), equity 0.8472 BTC against a high-water mark of 1.0027, with the last trade's exit, 2025-01-21 11:10 UTC | drawdown 15.12%, equity 0.8732 BTC against 1.0288, with the last trade's exit, 2025-03-17 07:03 UTC | as baseline | as structure trail |
| Pauses before the halt | 3 loss-streak (5 losses in a row, 24 h), 2 daily-loss (3%) | 7 loss-streak, 5 daily-loss | as baseline | as structure trail |
| First and last entry | 2024-12-22 20:04 to 2025-01-21 11:05 UTC | 2024-12-22 20:04 to 2025-03-17 05:37 UTC | as baseline | as structure trail |
| Trades (wins) | 35 (4) | 121 (31) | 35 (4) | 121 (31) |
| Weekly blocks | 5 | 11 | 5 | 11 |
| Exits by reason | stop 30, target 4, breakeven_stop 1 | stop 75, target 24, trail_stop 20, breakeven_stop 2 | as baseline | as structure trail |
| Mean R before fees and funding | -0.53 | -0.01 | -0.53 | -0.01 |
| Fees, mean R per trade | 0.41 | 0.29 | 0.41 | 0.29 |
| Funding, mean R per trade | +0.005 | +0.002 | +0.005 | +0.002 |
| Expectancy, net, R | -0.93 | -0.30 | -0.93 | -0.30 |
| 95% block-bootstrap interval | -1.57 to -0.66 (too few weeks to rely on) | -0.89 to 0.04 (too few weeks to rely on) | as baseline | as structure trail |
| Entries filled as taker | 24 of 35 | 62 of 121 | 24 of 35 | 62 of 121 |
| Mean winner / mean loser, R | 2.77 / -1.41 | 2.35 / -1.21 | as baseline | as structure trail |
| Holding minutes: mean, median, longest | 90, 27, 1,225 | 65, 24, 643 | as baseline | as structure trail |
| Smallest edge the count can tell from zero | 0.68 R | 0.66 R | 0.68 R | 0.66 R |

"Before fees and funding" is net R plus the fees and minus the funding of each trade; slippage is in the fill prices
and stays in. "Too few weeks to rely on": the report marks a weekly block-bootstrap interval on fewer than 30 weekly
blocks as too rough to say whether it excludes zero.

**What this shows.**

- **Under the go/no-go rules every configuration fails.** A halt in a test window fails a candidate
  ([go-no-go/preregistration.md](go-no-go/preregistration.md), section 1, "Risk limits in force during every
  backtest", item 2: criteria A4 and C2 count as failed, "halted by drawdown"). This one-year run is not a
  walk-forward test window, but the same halt would end each configuration's window.
- **The time stop changed nothing before the halt.** No trade lasted 96 LTF bars (1,440 minutes); the longest
  lasted 1,225 minutes. The time-stop run is byte-identical to the baseline, and "both on" to the structure trail
  alone. This does not test a time stop over a year: it says that in the month the baseline traded, no trade
  stayed open long enough for it to act.
- **The structure trail changed the trades, over a longer period.** 20 of its 121 trades exited on a trailed stop,
  31 of 121 won against 4 of 35, and its mean loser was smaller. But it halted on 2025-03-17, eight weeks after the
  baseline, so it covers about twelve weeks against the baseline's four. "The variant halted later" and "the variant
  was better per trade" are different claims. The second is not shown: the two samples come from different periods,
  both intervals rest on too few weeks, and the difference in net R (0.63 R) is smaller than the smallest edge either count alone can tell
  from zero (about 0.7 R), and a difference between two samples needs more.
- **Neither made money before costs.** Before fees and funding the baseline lost 0.53 R a trade and the structure
  trail 0.01 R. Fees took 0.29 to 0.41 R a trade, and 24 of 35 and 62 of 121 entries filled as taker (issue #179).

**What it cannot show.** Whether either exit is better per trade on the same entries; anything about the 2025 months
after the halts; anything about other years or market regimes (see "What one year cannot show" above). Three
variant runs against one baseline are three looks at the same data. The merged breadth run (PR #157) was made before
PRs #149 and #145, so its trade count is not comparable with this baseline. The full range is issue #188.

**Observed in the baseline trade log** (for other issues; no code is changed here):

- The same planned entry is traded again after stop-outs, up to four times: 93831 and 97903 four times each, 98537.5
  three times.
- The tightest stops are a very small share of price, and their fees are large in R: a stop 0.042% of price from the
  entry (98139.5 to 98180.5) paid fees of 1.68 R, and one 0.05% from it (94500 to 94547.5) paid 1.39 R. Issues #179
  and #180 cover these.

**Abandoned trials.** The four full-range trials `tr_2c48d6cf8f3069bb`, `tr_b35dcac26243a428`, `tr_ea764d7bf2b65dc2`
and `tr_f352ac78d2edf096` were stopped by the tool's 2-hour limit with no result (above, "Change of range").

## Full research range (V08c, issue #188)

Fixed on 2026-12-03, before any of these four runs started. No code and no parameter changes: the four
pre-registered configurations above (`v08a-baseline`, `v08a-structure`, `v08a-timestop`, `v08a-both`) on the
primary range 2019-05-01 to 2025-12-01, exactly as "Pre-registered runs" lists them. Run ids `v08c-baseline`,
`v08c-structure`, `v08c-timestop` and `v08c-both`; `purpose` names the task and is not in the config hash.

- **Engine.** Master after PR #177 (issue #134, bounded bar maps), which also holds PR #184 (issue #179) and PR
  #207 (issue #193). The one-year results above were made before #184 and #207, so the two ranges also differ in
  engine and are not one table.
- **Run time.** One run is started first as a timing probe; its replay speed over the first minutes gives a
  projected total. The 6-hour wall-clock cap above applies to each run; a run that passes it is stopped and stays in
  the ledger as abandoned.
- **Reported:** the list in "What is reported" above, plus each run's drawdown halt and pauses (from its `RISK
  LIMIT` log lines), its first and last entry, and results by year.

**How the runs were made.** Each config is the common config above (already on the full range) with its run's extra
keys; `family` and `purpose` are not in the config hash. The config files and logs live in a folder outside the repo
(`$CFG`), because the run command refuses a working tree with changes or untracked files that are not git-ignored
(the trial ledger aside) unless `--allow-dirty` is given, which these runs did not use. From the repo root, with the
data fetched under `data/` ([benchmark-tsmom.md](benchmark-tsmom.md), "Running it"), for each run id:

```bash
node --max-old-space-size=12000 scripts/backtest/run.js --config "$CFG/v08c-baseline.json" --run-id v08c-baseline \
  > "$CFG/v08c-baseline.log" 2>&1
node scripts/backtest/report.js runs/v08c-baseline --seed 1 --reps 10000
```

The halt and pauses are the log's `RISK LIMIT` lines (the logs are not committed); trades, exits, R, fees and funding
come from `tradelog.csv` (gross R is `r_multiple + fees_r - funding_r`); taker entries are the entry fills in
`ledger.json` (label ending `|entry`) with `liquidity` `taker`; the rest is `report.md`. Each run had a watchdog that
sends `SIGTERM` after 6 hours; none came near it. A killed run would leave an abandoned trial (a `started` record
only), and a rerun needs a new run id.

### Results, full range

Run on 2026-12-03 at commit e3504e4 (master 6da8ac0 plus the documentation commit above; no code change), four trials
in `eval/trials/v08c-exit-full-range.jsonl`, each finished with a clean tree, each replaying all 3,464,640 bars.
Reports from `npm run backtest:report` (seed 1, 10,000 draws), risk events from each run's log. Measured on one
machine, not reproduced by CI.

**Run time.** A timing probe on the same engine and range (the #187 reversal run, the same config as the baseline
here) replayed 2.69 million bars in its first 300 s, which projected about 7 minutes. These four took 591 s, 625 s,
650 s and 710 s of wall time, running alongside other runs. Before PR #177 a full run was projected at about 5 hours.

**Every configuration was halted by the drawdown limit in 2019, so none covers the range.** No trade happened after
August 2019: the results by year are 2019 only (2020 to 2025: no trades). Under
[go-no-go/preregistration.md](go-no-go/preregistration.md) (section 1, "Risk limits in force during every backtest",
item 2) a halt in a test window fails a candidate; every configuration would fail on that ground alone.

| | Both off (baseline) | Structure trail | Time stop (96) | Both on |
|---|---|---|---|---|
| Trial | `tr_1dc8f7dfaeeaa9b7` | `tr_ead4868f33a908ac` | `tr_d4a737169736071e` | `tr_37fa96b7c938ee84` |
| Ledger sha256 | `8919bd1c…` | `9093d94c…` | `8919bd1c…`, byte-identical to the baseline | `9093d94c…`, byte-identical to the structure trail |
| Halt | drawdown 15.23% (limit 15%), equity 0.8716 BTC against a high-water mark of 1.0281, with the last trade's exit, 2019-07-22 17:04 UTC | drawdown 15.26%, equity 0.8771 against 1.0350, with the last trade's exit, 2019-08-20 20:15 UTC | as baseline | as structure trail |
| Pauses before the halt | 1 daily-loss (3%), 2 loss-streak (5 losses in a row) | 2 daily-loss, 3 loss-streak (a fourth logged with the halt) | as baseline | as structure trail |
| First and last entry | 2019-06-04 13:05 to 2019-07-22 16:31 UTC | 2019-06-04 13:05 to 2019-08-20 19:32 UTC | as baseline | as structure trail |
| Trades (wins) | 23 (3) | 58 (16) | 23 (3) | 58 (16) |
| Weekly blocks | 7 | 11 | 7 | 11 |
| Exits by reason | stop 20, target 3 | stop 37, target 11, trail_stop 10 | as baseline | as structure trail |
| Mean R before fees and funding | -0.49 | -0.07 | -0.49 | -0.07 |
| Fees, mean R per trade | 0.10 | 0.14 | 0.10 | 0.14 |
| Funding, mean R per trade | +0.0003 | +0.004 | +0.0003 | +0.004 |
| Expectancy, net, R | -0.59 | -0.20 | -0.59 | -0.20 |
| 95% block-bootstrap interval | -0.95 to -0.04 (too few weeks to rely on) | -0.55 to 0.13 (too few weeks to rely on) | as baseline | as structure trail |
| Win rate (95% Wilson) | 13.0% (4.5% to 32.1%) | 27.6% (17.8% to 40.2%) | as baseline | as structure trail |
| Profit factor | 0.39 | 0.74 | 0.39 | 0.74 |
| Max drawdown, cumulative R | 16.91 | 16.25 | 16.91 | 16.25 |
| Entries filled as taker | 0 of 23 | 0 of 58 | 0 of 23 | 0 of 58 |
| Mean winner / mean loser, R | 2.93 / -1.12 | 2.13 / -1.09 | as baseline | as structure trail |
| Holding minutes: mean, median, longest | 63, 33, 443 | 62, 44.5, 371 | as baseline | as structure trail |
| Results by year (exit year) | 2019: 23 trades, -13.65 R; 2020 to 2025: none | 2019: 58 trades, -11.85 R; 2020 to 2025: none | as baseline | as structure trail |
| Smallest edge the count can tell from zero | 0.85 R | 0.60 R | 0.85 R | 0.60 R |

The baseline is the same config as the reversal run of issue #187 (`tr_a19c7420c61d42a2`, config hash `9077656d…`),
run on the same engine from another branch; the two broker ledgers are byte-identical. No entry filled as taker: since
PR #184 a queued limit entry is no longer sent as a stop-market order once price is inside its zone (issue #179). The
default fee rates are the venue's commissions read on 2026-12-02, not its 2019 schedule
([backtest-simbroker.md](backtest-simbroker.md)).

**What this shows.**

- **Every configuration fails under the go/no-go rules** (the halt, above).
- **The time stop changed nothing.** No trade lasted 96 LTF bars (1,440 minutes); the longest lasted 443 minutes
  (baseline) and 371 (structure trail). Each time-stop run is byte-identical to its partner without it, as in the
  one-year runs. This says no trade in these months stayed open long enough for it to act, not that a time stop is
  useless.
- **The structure trail changed the trades, over a longer period.** 10 of its 58 trades exited on a trailed stop and
  16 of 58 won, against 3 of 23. It halted on 2019-08-20, four weeks after the baseline, so the two samples cover
  different periods (about 11 weeks of trading against 7). "Halted later" and "better per trade" are different
  claims. The difference in net R (0.39 R) is smaller than the smallest edge either count can tell from zero (0.60
  and 0.85 R), and both intervals rest on too few weeks, so the second claim is not shown.
- **Neither made money before costs.** Before fees and funding the baseline lost 0.49 R a trade and the structure
  trail 0.07 R.
- **The full range does not answer the question it was meant to.** With the risk limits on, as they always are, no
  configuration reached 2020; six of the 6.6 years were not traded. The one-year results above (2024-12 to 2025-11,
  on an engine without PRs #184 and #207) were also all halted. The two ranges cover different periods on different
  engines and are not one comparison.

## Part 2: partial target (variant V08b)

The third exit from the plan's section 8 list: take part of the position off at an earlier target, and let the rest
run to the plan's target. It is a **research variant, not a course rule**: the course names two preset plans (Plan #1,
breakeven at 2R and target 3R; Plan #2, breakeven at 1R and target 2R; spec section 11.3) and never a scale-out. It is
off by default, and a run or an engine without it behaves exactly as before (the same normalised config, config hash,
parameter hash, ledger, order calls and decisions; tests pin each of these).

It changes the order path, which also runs live, so the order flow below matters more than the backtest number. It is
not a go/no-go candidate ([go-no-go/preregistration.md](go-no-go/preregistration.md), section 2).

### The rule (`partialTarget`)

When the entry fills, the engine places three reduce_only legs instead of two:

1. the stop, for the whole filled amount (unchanged);
2. the **partial leg**, a limit labelled `<uid>|ptgt`, for `fraction` of the filled amount rounded down to the size
   step (10 USD on BTC-PERPETUAL), at `atR` times the planned risk from the planned entry, rounded toward the entry to
   the tick (as the plan's target is);
3. the final target, at the plan's price as before, for the rest.

The partial leg and the final target together are the filled amount, never more. The partial leg is sent before the
final target, so on a bar that reaches both it fills first.

When the partial leg fills, the stop is cut to the open position with one `editStopOrder`, which changes its size and,
when `breakeven` is on and the leg filled completely, moves it to the planned entry in the same edit. The breakeven
move follows the checks every stop move has (`exits.nextStop`): only toward profit, never to or past the current price,
never within `minStopDistanceTicks` of it; when it fails them only the size is cut. The plan's own stop moves
(breakeven at the plan's level, a trail) carry on afterwards and only ever tighten the stop further.

No partial leg is placed when the amount cannot be split into whole size steps with something left for the final
target (for example a 10 USD trade), or when the final target is not beyond the partial price (a `zone_target` plan
whose opposing zone is nearer than `atR`). That trade is placed as without the setting, and the log says why.

### Parameters

`partialTarget` is one setting group: `null` or missing is off; on, it is an object with exactly these three keys.
Like `timeStopBars` it is not in `DEFAULT_PARAMS`, so the recorded parameters of a run without it are unchanged.

| Key | Research default | Source |
|---|---|---|
| `atR` | **1** | Research default. The course has no partial target; 1R is the earliest level it names, Plan #2's breakeven move, whose stated aim is "Reduces risk quickly" (spec section 11.3, read in `wiki/TradingStrategyDoc_text_only.md`). The partial takes risk off at that same level. Must be above 0 and below the plan's take-profit level (3R under the default Plan #1) |
| `fraction` | **0.5** | Research default with no source: an even split, so neither leg dominates the result. Above 0 and below 1 |
| `breakeven` | **true** | Research default: Plan #2's breakeven at 1R, applied where the partial fills. Under the default Plan #1 the stop would otherwise move to breakeven only at 2R |

One parameter set, fixed here before any run, not swept. What it implies, before costs and with no data used: under
Plan #1 a trade that reaches 3R makes 0.5 x 1 + 0.5 x 3 = 2R instead of 3R; one that reaches 1R and then returns to
the entry makes +0.5R instead of the -1R of a stop-out (the breakeven stop fills at the entry); one that never reaches
1R loses 1R as before. Slippage on the breakeven stop and the extra maker fee of the partial fill come off those
figures.

`exits.assertExitRules` refuses a `partialTarget` that is not `null` or such an object, a missing or extra key, values
out of range, an `atR` at or above the plan's take-profit level, and the setting with `exitRules: "legacy"` (the
legacy exit paths do not implement it). The run config refuses it under `tsmom` and `carry`.

### Order flow and edge cases

Each case has a test in `__tests__/engine.exits.v08b.unit.test.js`, in the engine as `TradingLogic` drives it (the
order side is `TradeManager`, which `TradingLogic` uses; `StrategyEngine` only validates the setting and builds the
same brackets with it on and off, tested). `__tests__/backtest.order-parity.v08b.unit.test.js` runs one seeded replay
with the setting on through the simulated broker and through the Deribit adapter on a faked network, and requires the
same order actions, the same ledger, and the partial leg reduce_only on the wire.

| Case | What happens |
|---|---|
| The partial leg fills | The stop is cut to the open position (and moved to breakeven when the setting says so and the leg filled completely). An entry remainder still resting is cancelled: nothing is added to a trade after a partial exit |
| The partial leg fills in part (live) | Each fill update cuts the stop to the position; the breakeven move waits until the leg has filled completely |
| The stop fills, before or after the partial | One-cancels-other: the final target, the partial leg and any entry remainder are cancelled |
| The final target fills | The stop, the partial leg and any entry remainder are cancelled. If the position is still open (the partial leg never filled: rejected, or cancelled by the exchange), the rest is closed at market at once, because its stop was just cancelled |
| The partial leg is rejected when placed | The trade carries on with its stop for the whole position and the final target for the rest (an alert is printed). If the stop or the final target is rejected, the bracket is flattened as before, the partial leg cancelled with it |
| The partial and the stop on the same bar | The simulated broker's same-bar rule decides the order (`sameBarMode`; the default is pessimistic: the stop first, then the reduce_only limits, which are cancelled when nothing is left to reduce). When the partial update arrives the position is already flat: the trade ends, the other legs are cancelled, no edit is sent |
| The stop edit is refused or throws | The old (reduce_only) stop stays and the cut is tried once more on a poll at least 1 s later; refused again, the rest is closed at market (`flattenBracket`). Issue #252, see [risk-limits.md](risk-limits.md#failed-stop-edits) |
| The stop edit is dropped silently | An adapter that resolves without making the edit (the Deribit adapter did so before #151). Each poll compares the resting stop with the position; a stop still larger after an edit to that very size was sent closes the rest at market, so it is never larger for more than one poll |
| The position, or the open orders, are unknown when the partial fills | Nothing is changed; the next poll that knows both cuts the stop |
| An entry fill arrives after the partial filled | A replayed update with no new fill changes nothing. A real new fill (an entry remainder that filled before its cancel) closes the position at market, as does a position found larger than the cut stop by the reconcile |
| A partial leg rests with no stop | A broken bracket: it is cancelled (`removeBrokenBracketOrders`) |
| The time stop (V08a) after a partial | The close is for what is left, and the partial label is cancelled with the other legs |
| A restart with an open position and resting legs | The new process adopts the bracket from its stop and final target as before (a resting partial leg does not change that). If the partial filled before the restart and the stop was not cut, the first poll cuts it to the position, size only: the breakeven move is not applied after a restart, because the new process cannot tell a partial exit from any other reduction |
| Labels | `|ptgt` is five characters, within `uidSuffixReserve` (7, the length of `|target`), so every label stays within `uidMaxLength` (64) |

The risk limits and the live gate apply unchanged. The partial leg is reduce_only, so like every protective order it
is never blocked by a pause or a halt; it can only reduce the position. Nothing here enables live trading.

### The trade log with two exits

A trade is still one round trip of the position, flat to flat (`src/backtest/tradelog.js`), so a trade with a partial
exit is one row with two (or more) exit fills:

- **R** (`r_multiple`) is the net P&L of the whole round trip over the planned risk of the **whole** entry amount:
  realised P&L of every exit fill, minus every fee (the entry's and each exit's), plus funding, divided by
  `entry amount x |1/entry - 1/stop|` (inverse) or `entry amount x |entry - stop|` (linear), from the planned entry
  and stop. Each exit therefore counts by its size: half the position taken off at +1R adds 0.5R.
- **Fees in R** (`fees_r`) are all fees of the round trip over the same planned risk.
- **`exit_price`** is the average of the exit fills weighted by amount (harmonic for an inverse contract);
  **`exit_time`**, **`holding_minutes`** and **`bars_in_position`** run to the last exit fill.
- **MAE and MFE** are price excursions in R over the whole holding period, entry bar to last exit bar, as for any trade.
  They are not weighted by the size still open: an excursion after the partial counts as if the whole position were
  open.
- **`exit_reason`** names the last exit fill, as for every trade: a trade that took the partial and then hit the
  final target is `target`; one whose rest left on the stop moved to the entry is `breakeven_stop`. A stop edit that
  only cut the size and left the stop at its planned price is not a move, so such an exit reads `stop`. The new value
  **`partial_target`** is used when the partial leg is itself the last exit fill. No existing value or column changes;
  the number of trades that took the partial is counted from the `|ptgt` fills in the ledger.

### Limits

- **Live fills.** In the replay the partial leg fills as a resting maker limit under the broker's fill rule, in full,
  with no queue: this favours the variant (live, a limit at a level price only touches may not fill). Live, a limit
  can fill in part or not at all; the flow above handles both, but no live run has been made.
- **Stop trigger price.** As for V08a: live stops trigger on the mark price, the replay on 1-minute trade prices. The
  breakeven stop sits close to price after a partial, so this matters for it.
- **Memory only.** Which brackets have taken their partial is kept in memory. After a restart the stop is cut to the
  position but not moved to breakeven.
- **One parameter set.** `atR` 1, `fraction` 0.5, `breakeven` true. Nothing is tuned.
- **Risk limits (task T24).** The drawdown halt, loss-streak pause and daily loss limit apply in every run, so the two
  runs below can stop trading at different dates.

### Pre-registered runs (V08b)

Fixed on 2026-12-03, before the first real-data run with this code. Nothing here changes after a result is seen.

- **Code:** `master` merged into the branch first, so the runs include PR #184 (issue #179: a queued limit entry is
  not sent once price is inside its zone). The V08a one-year results above were made before that fix and are not
  comparable with these.
- **Instrument and data:** BTC-PERPETUAL, `data/deribit/BTC-PERPETUAL/1/manifest.json` and
  `data/deribit/BTC-PERPETUAL/funding.csv`.
- **Range: 2024-12-01 to 2025-12-01**, the range of the merged breadth run (PR #157). Why not the full research range
  (2019-05-01 to 2025-12-01): the first full-range zone runs on the build host (V08a, above) were stopped by a 2-hour
  tool limit after replaying about 2.1 of 3.6 million 1-minute bars, with no result, and a full run was projected at
  about 5 hours because the cost per bar grows with the length of the run (issue #134; its fix, PR #177, is not
  merged). This was decided on run time alone, before any V08b result existed. The full range is issue #209 (V08d),
  which depends on #134.
- **Preset and costs:** the daily preset (HTF 1D, ITF 60, LTF 15), default broker costs (no `broker` key), funding
  from the fetched history, 1 BTC starting equity. Every other rule switch at its spec value (exit plan Plan #1).
- **Exactly two configurations**, one trial each:

| Run id | Family | Extra keys |
|---|---|---|
| `v08b-1y-baseline` | `zone-baseline` | none (partial target off) |
| `v08b-1y-partial` | `v08-exit-engineering` | `"partialTarget": {"atR": 1, "fraction": 0.5, "breakeven": true}` |

The two configs, exactly as run. `family` and `purpose` go into the trial record but not into the normalised config or
its hash (`scripts/backtest/run.js`, `normaliseConfig`), so the two configs differ in their hash only by
`partialTarget`. `v08b-1y-baseline.json`:

```json
{
  "family": "zone-baseline",
  "purpose": "V08b paired baseline: every rule switch at its spec value, partial target off",
  "instrument": "BTC-PERPETUAL",
  "data": {"manifest": "data/deribit/BTC-PERPETUAL/1/manifest.json"},
  "fundingHistory": "data/deribit/BTC-PERPETUAL/funding.csv",
  "from": "2024-12-01",
  "to": "2025-12-01",
  "timeframes": "daily",
  "startingEquityBTC": 1
}
```

`v08b-1y-partial.json`:

```json
{
  "family": "v08-exit-engineering",
  "purpose": "V08b partial target on: research default atR 1, fraction 0.5, breakeven true",
  "instrument": "BTC-PERPETUAL",
  "data": {"manifest": "data/deribit/BTC-PERPETUAL/1/manifest.json"},
  "fundingHistory": "data/deribit/BTC-PERPETUAL/funding.csv",
  "from": "2024-12-01",
  "to": "2025-12-01",
  "timeframes": "daily",
  "startingEquityBTC": 1,
  "partialTarget": {"atR": 1, "fraction": 0.5, "breakeven": true}
}
```

To reproduce: fetch the history once as [data.md](data.md) describes (`npm run fetch:deribit`, BTC-PERPETUAL, 1-minute
bars and funding, ending at `--to 2025-12-01`), check out the commit named in the results below, keep the two files
outside the repo (or commit them; the run command refuses a dirty tree), and run:

```bash
node --max-old-space-size=12000 scripts/backtest/run.js --config v08b-1y-baseline.json --run-id v08b-1y-baseline-m24e1f15
node --max-old-space-size=12000 scripts/backtest/run.js --config v08b-1y-partial.json --run-id v08b-1y-partial-m24e1f15
```

Each run writes `runs/<run id>/` (git-ignored: `ledger.json`, `tradelog.csv`, `report.md`, `metrics.json`) and appends
its trial to `eval/trials/<branch>.jsonl`. The `ledger_sha256` in the trial's `finished` record identifies the
ledger: a rerun on the same commit and data gives the same hash.

**Rerun on the new master (added 2026-12-03 after 20:12 UTC, before any run on it).** After the two trials below were
run, `master` moved to 24e1f15 (PR #207, issue #193: one bracket per zone pair; a queued or resting bracket keeps its
score only while it holds), which changes which entries the engine takes. Trials from before that commit are not
comparable with later ones. So the same two configurations, unchanged, are run again with run ids
`v08b-1y-baseline-m24e1f15` and `v08b-1y-partial-m24e1f15` on the branch with 24e1f15 merged, and those are the
reported result. The first two trials stay in the ledger and are labelled "before #193" wherever they are named.

**What is reported**, for each run: the risk-limit halt (which limit, date, equity) and the pauses, from the run's log;
the first and last entry dates; the trade count; exits by reason and how many trades took the partial; gross R
(before fees and funding), fees in R, net R (expectancy) with the report's 95% weekly block-bootstrap interval; how
many entries filled as taker (issue #179); and the smallest edge the count can tell from zero. If the two runs halt at
different dates they cover different periods: "the variant halted later" and "the variant was better per trade" are
different claims, and only a comparison over the same entries could support the second. Under the go/no-go rules a
halt in a test window fails a candidate.

**What one year cannot show.** One year is one stretch of market conditions. A partial target pays most in a market
that reaches 1R often and 3R rarely, and costs most in one that runs to the target, so the effect seen in one year may
not hold in another. One year also gives few trades before a halt, so the interval is wide and the smallest edge the
count can prove is large. The runs answer "did the partial target change the trades in this year", not "is it better".

### Results (V08b, one year, 2024-12-01 to 2025-12-01)

Run on 2026-12-03 at branch commit bac4d4a, which contains `master` 24e1f15 (PR #207, issue #193) and PR #184 (issue
#179). The pre-registration above was committed first, at b48190c, and the rerun note at bac4d4a itself, both before
the runs they describe. The trial records show a clean tree (`git.dirty: false`) at bac4d4a. After bac4d4a this branch
changed no engine code (only docs, tests, coverage floors, the leaderboard and merges of `master` commits that touch
no engine file), so the merged code runs these configs the same way; bac4d4a stays reachable from the pull request.

Where each figure comes from. One trial each in `eval/trials/v08b-partial-targets.jsonl`; its `finished` record holds
the trade count, mean R and the full `ledger_sha256` (baseline
`6d7f48c400287ce88260ce39a0a5477152424893d4011ca7bb294d195d317254`, partial target
`2d868e19ae958ed5b8be8a3c63070706efddcb201c5a9e94d7da3ad16612ae09`). Every other figure in the table is read from that
run's `runs/<run id>/report.md`, `metrics.json` and `tradelog.csv` (seed 1, 10,000 bootstrap draws) and the halts and
pauses from the run's console log; those files are not committed (`runs/` is git-ignored) and are rebuilt by the
commands above. Measured on one machine, not reproduced by CI.

**Both configurations lost money and were halted by the drawdown limit, at different dates.** The risk limits run
inside every backtest (task T24). Each halt followed the run's last exit (the log line carries no time; the halt is the
next event after that exit). The baseline stopped trading on 2025-03-22, the partial-target run on 2025-04-16, so the
variant covers about seventeen weeks against the baseline's thirteen.

| | Partial target off (baseline) | Partial target on |
|---|---|---|
| Trial | `tr_be13efe4bebb9d0b` | `tr_2c66c17e7d3a6c64` |
| Run id | `v08b-1y-baseline-m24e1f15` | `v08b-1y-partial-m24e1f15` |
| Family | `zone-baseline` | `v08-exit-engineering` |
| Ledger sha256 (full value above) | `6d7f48c4…` | `2d868e19…` |
| Halt | drawdown 15.33% (limit 15%), equity 1.0204 BTC against a high-water mark of 1.2052, after the exit at 2025-03-22 13:28 UTC | drawdown 15.29%, equity 0.8821 BTC against 1.0413, after the exit at 2025-04-16 10:32 UTC |
| Pauses before the halt | 5 loss-streak (5 losses in a row, 24 h), no daily-loss | 3 loss-streak, no daily-loss; a fourth loss-streak pause was logged with the halting trade, after the halt |
| First and last entry | 2024-12-20 17:56 to 2025-03-22 11:52 UTC | 2024-12-20 17:56 to 2025-04-16 10:16 UTC |
| Trades (wins) | 67 (18) | 115 (54) |
| Weekly blocks | 10 | 14 |
| Exits by reason | stop 47, target 18, breakeven_stop 2 | stop 59, breakeven_stop 37, target 19 |
| Trades that took the partial | none | 56: 37 then left on the breakeven stop, 19 then reached the target |
| Mean R before fees and funding | +0.11 | -0.02 |
| Fees, mean R per trade | 0.23 | 0.22 |
| Funding, mean R per trade | +0.001 | +0.000 |
| Expectancy, net, R | -0.12 | -0.24 |
| 95% block-bootstrap interval | -0.43 to 0.30 (too few weeks to rely on) | -0.45 to -0.01 (too few weeks to rely on) |
| Entries filled as taker | 0 of 67 | 0 of 115 |
| Mean winner / mean loser, R | 2.92 / -1.23 | 0.87 / -1.23 |
| Holding minutes: mean, median, longest | 82, 38, 786 | 73, 29, 1,019 |
| Smallest edge the count can tell from zero (95%, 80% power; the report's `min_detectable_edge_r`) | 0.65 R | 0.32 R |

"Before fees and funding" is net R plus the fees and minus the funding of each trade; slippage is in the fill prices
and stays in. No entry filled as taker in either run: since PR #184 (issue #179) a limit entry is no longer sent once
price is inside its zone, so the stop-market entries that paid the taker fee in the V08a runs are gone. Fees are still
about 0.22 R a trade. "Too few weeks to rely on" is the report's own label for a weekly block bootstrap on fewer than
30 blocks: the variant's interval ends just below zero, but on 14 blocks it is not evidence of a negative edge.

**What this shows.**

- **Under the go/no-go rules both configurations fail**: each was halted by the drawdown limit
  ([go-no-go/preregistration.md](go-no-go/preregistration.md), section 1). The partial target is not a go/no-go
  candidate in any case.
- **The variant halted later; that is not the same as being better per trade.** It traded about three and a half
  weeks longer and took 115 trades against 67. Its mean net R per trade was lower (-0.24 against -0.12) and its mean R before costs was
  below zero (-0.02 against +0.11).
- **On the same entries the partial target cost R in this period, by less than the sample can resolve.** All 67
  baseline trades were also taken by the variant (its other 48 came after the baseline's halt). A descriptive look at
  those 67, not pre-registered, matched on uid and entry time in the two trade logs: mean net R -0.12 off and -0.28 on, a per-trade difference of -0.16 R with a standard
  deviation of 1.12 R, a standard error of about 0.14 R, so the difference is not distinguishable from zero. Of the 67,
  11 stop-outs became a partial plus a breakeven exit (better), 7 target exits became a partial plus a breakeven exit
  and 11 stayed target exits but with half the position taken at 1R (both worse).
- **What the partial changes.** The share of trades above zero rose from 27% to 47% and the mean winner fell from
  2.92 R to 0.87 R. In this sample enough trades ran to 3R that taking half off at 1R gave back more than the breakeven
  exits saved, by a margin the sample cannot tell from zero.
- **Neither made money net of costs.** The baseline made +0.11 R a trade before costs and paid 0.23 R in fees. This is
  one stretch of weeks before a halt, not evidence of an edge.

**What it cannot show.** Whether the partial target helps in another period or market regime (see "What one year
cannot show" above); anything after the halts; anything about other values of `atR`, `fraction` or `breakeven`, none
of which was tried. The V08a one-year results above were made before PRs #184 and #207 and are not comparable with
these. The full range is issue #209.

**Trials run before #193 (not comparable, not reported above).** The same two configurations were first run at commit
b48190c, on `master` 426a942, before PR #207 changed which entries the engine takes: `tr_d61f6e526babe1ca` (baseline,
run id `v08b-1y-baseline`) and `tr_1049ccf71dbdf1bc` (partial target, `v08b-1y-partial`). Both finished; they stay in
the ledger. Both halted on 2025-03-21 after the same trade; the variant's mean net R was -0.31 against the baseline's
-0.06, the same direction as above. They are named here so the ledger's four V08b trials are all accounted for.

### Full research range (V08d, issue #209)

Fixed on 2026-12-04, before the partial-target run started. No code and no parameter changes: the two V08b
configurations above, with only the range changed to 2019-05-01 to 2025-12-01, the holdout boundary. `purpose` names
the range; it is not in the config hash.

- **Partial target on**, family `v08-exit-engineering`, run id `v08d-partial`: one new run on this branch, master
  e36300c plus this documentation commit.
- **Partial target off is not run again.** Its full-range config has the same config hash (`9077656d…`) and
  parameter hash (`383fcc92…`) on e36300c as the reversal run of issue #187 (`tr_a19c7420c61d42a2`, on master
  6da8ac0 plus a documentation commit), which is cited instead. The code between the two commits adds variants that
  are off unless set (V02, V04, V13, V08b, each pinned by tests), issue #168's clock-jump check (fed the simulated
  clock in a backtest), and V10a's zone features, which add fields to the decision records and the trade log but no
  rule reads them. The two commits differ, so the pairing rests on that reading of the diff, and the results say so.
- **Engine.** Both sides run with PRs #177, #184 and #207, like the one-year rerun above (made at 24e1f15).
- **Reported:** the list in "What is reported" above, plus results by year.

**How the run was made.** The partial-target config, `$CFG/v08d-partial.json`, exactly as run:

```json
{
  "family": "v08-exit-engineering",
  "purpose": "V08d partial target on: research default atR 1, fraction 0.5, breakeven true; full research range 2019-05-01 to 2025-12-01 (issue #209)",
  "instrument": "BTC-PERPETUAL",
  "data": {"manifest": "data/deribit/BTC-PERPETUAL/1/manifest.json"},
  "fundingHistory": "data/deribit/BTC-PERPETUAL/funding.csv",
  "from": "2019-05-01",
  "to": "2025-12-01",
  "timeframes": "daily",
  "startingEquityBTC": 1,
  "partialTarget": {"atR": 1, "fraction": 0.5, "breakeven": true}
}
```

Its config hash is `f94ad1c9ff7305c052b6ab7cd401409a06685df26a0331648f6dc132293138fc` (`family` and `purpose` are
not in it); a rerun writes it as `config_hash` in the trial's `started` record. The partial-target-off side is the
reversal config of [variant-zone-break.md](variant-zone-break.md), "Full research range (V03b, issue #187)", config
hash `9077656dde795d43cf890c12c403986145402a154349aa107597cdad82d12856`; its trial `tr_a19c7420c61d42a2` ran on
commit 45d7464 (master 6da8ac0 plus that page's documentation commit), and that page gives its command. Both read
the BTC-PERPETUAL data manifest with sha256 `6a774aa5e10fef198f14ada2a6eaab600fbda919b613a0e36926214fa65937b1`
(`data.manifest_sha256` in each `started` record; compare with `shasum -a 256
data/deribit/BTC-PERPETUAL/1/manifest.json`).

`$CFG` is any folder outside the repo (`export CFG=<folder>`); the config file and the log live there, because the
run command refuses a working tree with changes or untracked files that are not git-ignored (the trial ledger aside)
unless `--allow-dirty` is given, which this run did not use:

```bash
node --max-old-space-size=12000 scripts/backtest/run.js --config "$CFG/v08d-partial.json" --run-id v08d-partial \
  > "$CFG/v08d-partial.log" 2>&1
node scripts/backtest/report.js runs/v08d-partial --seed 1 --reps 10000
```

The halt and pauses are the log's `RISK LIMIT` lines (the log is not committed); trades that took the partial are the
trades whose bracket has a fill labelled `|ptgt` in `ledger.json`; the rest comes from `tradelog.csv` and `report.md`.
The run was wrapped in a watchdog outside the repo that would send `SIGTERM` after 6 hours; it never fired, and the
run took 294 s, so a rerun needs no watchdog.

#### Results (V08d, full range, 2019-05-01 to 2025-12-01)

Partial target on: trial `tr_3eeee86dd5765216` (`eval/trials/v08d-partial-targets-full-range.jsonl`), finished with a
clean tree at commit 773346f (master e36300c plus the documentation commit above), all 3,464,640 bars replayed.
Partial target off: the shared baseline `tr_a19c7420c61d42a2` (issue #187), not run again (above). Measured on one
machine, not reproduced by CI. Not one table with the one-year results above, which cover another period.

**Both configurations were halted by the drawdown limit in 2019, so neither covers the range.** The halt lines are
`RISK LIMIT | drawdown` in both logs; no trade happened after 2019. Under
[go-no-go/preregistration.md](go-no-go/preregistration.md) (section 1, "Risk limits in force during every backtest",
item 2) a halt in a test window fails a candidate.

| | Partial target off (shared baseline) | Partial target on |
|---|---|---|
| Trial | `tr_a19c7420c61d42a2` | `tr_3eeee86dd5765216` |
| Ledger sha256 | `8919bd1c…` | `ad3de9e8…` |
| Halt | drawdown 15.23% (limit 15%), equity 0.8716 BTC against a high-water mark of 1.0281, after the exit at 2019-07-22 17:04 UTC | drawdown 15.37%, equity 0.8640 against 1.0209, after the exit at 2019-09-02 20:18 UTC |
| Pauses before the halt | 1 daily-loss (3%), 2 loss-streak (5 losses in a row) | 3 loss-streak, no daily-loss; a fourth loss-streak pause was logged with the halting trade, after the halt |
| First and last entry | 2019-06-04 13:05 to 2019-07-22 16:31 UTC | 2019-06-04 13:05 to 2019-09-02 20:15 UTC |
| Trades (wins) | 23 (3) | 75 (30) |
| Weekly blocks | 7 | 13 |
| Exits by reason | stop 20, target 3 | stop 45, breakeven_stop 16, target 14 |
| Trades that took the partial | none | 30: 16 then left on the breakeven stop, 14 then reached the target |
| Mean R before fees and funding | -0.49 | -0.13 |
| Fees, mean R per trade | 0.10 | 0.17 |
| Expectancy, net, R | -0.59 | -0.30 |
| 95% block-bootstrap interval | -0.95 to -0.04 (too few weeks to rely on) | -0.55 to -0.05 (too few weeks to rely on) |
| Win rate (95% Wilson) | 13.0% (4.5% to 32.1%) | 40.0% (29.7% to 51.3%) |
| Profit factor | 0.39 | 0.60 |
| Max drawdown, cumulative R | 16.91 | 25.27 |
| Entries filled as taker | 0 of 23 | 0 of 75 |
| Results by year (exit year) | 2019: 23 trades, -13.65 R; 2020 to 2025: none | 2019: 75 trades, -22.43 R; 2020 to 2025: none |
| Smallest edge the count can tell from zero | 0.85 R | 0.42 R |

**What this shows.** Both lost money before and after costs over the part of 2019 each traded. The partial target
changed the trades: 30 of its 75 took the partial, it won more often with smaller wins (mean winner 1.13 R), and it
halted six weeks later than the baseline, so the two cover different periods (about 13 weeks of trading against 7).
"Halted later" and "better per trade" are different claims; the difference in net R (0.29 R) is inside the smallest
edge the baseline's count can detect, both intervals rest on too few weeks, and the samples come from different
periods, so the second claim is not shown. With the risk limits on, as they always are, neither run reached 2020: six
of the 6.6 years were not traded, and the full range adds no evidence about them.
