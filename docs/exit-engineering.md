# Exit engineering, part 1: structure trail and time stop (variant V08a)

The course's exits are fixed R targets: Plan #1 (breakeven at 2R, target 3R), Plan #2 and the opposing-zone target,
with an optional technical trail ([architecture.md](architecture.md), "Entries and exits (T23)"). The strategy
alignment plan (section 8) lists exit engineering as a later variant (V08): does trailing the stop behind market
structure, or closing a trade that has gone nowhere, change expectancy? This page covers two of its three exits. The
third, partial targets, changes the bracket's one-cancels-other handling and is a separate task (V08b, issue #148).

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
