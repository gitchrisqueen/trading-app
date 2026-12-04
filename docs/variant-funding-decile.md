# Funding-decile filter on zone trades (variant V04, `fundingFilter`)

The question this variant asks ([plan](plans/strategy-alignment-plan.md), section 8, V04, "One-sided, weak
evidence"): when perpetual funding is extreme, one side of the market is crowded and paying to stay in. Does a zone
trade that joins the crowd do worse? The filter vetoes such entries, and the same run with and without it shows
whether the vetoed trades were the worse ones.

It is a variant, not a rule of the written strategy: the spec has no funding rule, and `eval/rules.json` does not
list it. **Off by default.** A config or a parameters object without `fundingFilter`, or with `"off"`, behaves exactly
as before the filter existed: the same normalised config, config hash and parameter hash (pinned in
`__tests__/backtest.fundingfilter-config.unit.test.js`), and the same ledger, requests and decisions (the pinned
replay tests are unchanged).

The expected honest result is "no detectable effect": the evidence is weak and the zone strategy trades rarely. The
filter is built so that this answer can be trusted: no lookahead, both decision paths identical, and two runs that
differ only in this one setting.

## The rule

At each LTF decision, for every bracket that passed every rule of the strategy (the decision table, the
reward-to-risk minimum and the odds-enhancer minimum), just before it would be added to the queue:

1. **Knowledge time.** A row of `funding.csv` gives `interest_1h`, the funding of the hour that ENDS at `time_ms`
   ([backtest.md](backtest.md), "Funding history"). It is known only from `time_ms` on. At decision time `now` the
   filter reads only rows with `time_ms <= now`.
2. **Measure.** The decision hour H is `now` rounded down to the whole hour. The measure at an hour is the sum of
   `interest_1h` over the 8 rows that end at that hour and the 7 before it: the realised funding of the last 8 hours,
   as a fraction of the position. It is defined only when all 8 rows are there. With no measure at H (a missing row
   in those 8 hours), nothing is blocked.
3. **Reference.** Every measure of an hour in (H - 365 days, H], the current one included. With fewer than 7,884
   of them (90% of the 8,760 hours in the window), nothing is blocked.
4. **Top decile.** The current measure is in the top decile when at least 9 in 10 of the reference measures are
   strictly below it (integer arithmetic). **Ties:** a value tied with others counts only the values strictly below
   it, so a tie never pushes a value into the top decile: a stretch of identical values is not "extreme".
5. **Veto.** A `buy` (a new long) whose decision hour is in the top decile is not queued. A `sell` is never blocked.
6. **When it acts.** Only when a bracket would be queued. It does not remove a bracket already waiting in the queue,
   does not cancel a resting order and does not close an open position. It can only stop a bracket from being
   queued: it never places, widens or keeps one. Under the spec exit rules the queue holds one bracket per zone pair
   and a newer bracket replaces a queued one (issue #193, PR #207). A vetoed bracket is not queued, so it replaces
   nothing: a bracket of the same zone pair that the filter let through when it was queued stays in the queue, as it
   would have stayed had no newer bracket been found.
   The filter applies to the reversal entries of the strategy (`determineTrades`). Variant V03's
   `zoneTradeMode: "break_retest"` takes no such entry, so the backtest command and the engine itself
   (`StrategyEngine` and `TradingLogic`, through `assertMode`) refuse the two together (issue #234).
7. **Record.** In a backtest, a blocked bracket gets one record in `decisions.json` the first time it is blocked:
   `uid: null` (so the trade log never joins it to an order), `blockedUid` (the bracket's uid), `blocked: "Funding in
   its top decile"`, the usual facts (zone, timeframe, curve, trend, reward-to-risk, odds enhancers) and
   `fundingFilter` (`hour`, `measure`, `below`, `n`, `topDecile`, `reason`). With the filter on, every queued
   bracket's record also carries `blocked: null` and `fundingFilter`. In `StrategyEngine.evaluate` a blocked intent
   has `accepted: false`, `reason: "Funding in its top decile"` and `fundingFilter`.

Both decision paths apply it the same way: `TradingLogic.determineTrades` (live and backtest) through
`TradingLogic.entryFilter`, and `StrategyEngine.decideTrades` through `StrategyEngine.entryFilter`. Both call the one
pure module `src/engine/fundingfilter.js`. `entryFilter` is one function that returns null when no filter is on, or
`{blocked, ...facts}`. The slow-trend gate (V02, `slowTrendGate`) runs through the same hook. With both on, a
bracket is queued only when neither blocks it; the reason recorded is the first that blocks (slow trend, then
funding) and the record carries both filters' facts (`__tests__/engine.entryfilters-combined.unit.test.js`).

**Funding source.** The funding rows are data, not a parameter: the backtest command loads them with
`loadFundingRows` (`src/backtest/fundinghistory.js`, through the holdout guard) from the window's start
(`from` minus 365 days and 8 hours) to `to`, and hands them to the engine through `runBacktest({fundingRows})` and
the `TradingLogic` option `fundingRows`. The parameters stay plain values, so the trial ledger records them as before.
**Live there is no funding source:** with `fundingFilter: "on"` and no `fundingRows`, the `TradingLogic` constructor,
`init` and `StrategyEngine.evaluate` refuse to start, rather than let every trade pass. An empty `fundingRows` array is
refused the same way (issue #234): with no rows the filter has no measure and blocks nothing.

## Parameters

No source was read for any of these numbers; the plan gives none. Each is a research default, fixed before the first
run and not tuned. There is one parameter set; nothing is swept.

| Parameter | Value | Source |
|---|---|---|
| `fundingFilter` | absent or `"off"` (default), `"on"` | The switch. Not added to `DEFAULT_PARAMS`, so the parameter hash of every run without it is unchanged. Needs `fundingHistory`; refused with `tsmom`, `carry` and `zoneTradeMode: "break_retest"` |
| Measure | the sum of `interest_1h` over the last 8 whole hours (`MEASURE_HOURS`) | Research default. 8 hours is the unit Deribit quotes funding in (`interest_8h`); summing the hourly rows keeps the knowledge time of each hour exact, where `interest_8h` is only "close to" that sum ([backtest.md](backtest.md)) |
| Reference window | trailing 365 days (`WINDOW_DAYS`) | Research default. A trailing window follows changes in the funding level over the years; an expanding one would rank 2024 funding against 2019's. One year holds every season once |
| Minimum history | 7,884 measures (90% of the window, `MIN_MEASURES`); before that nothing is blocked | Research default. A decile of a short history is noise; with less than the window the filter passes every bracket and the record says `too little funding history` |
| Top decile | at least 9 in 10 of the window strictly below the current measure | Research default, the plan's word "decile" |
| Side | only new longs are vetoed; no mirror for shorts in the bottom decile | Research default. The plan calls the evidence one-sided. The median 8-hour funding on the fetched BTC file is positive ([backtest.md](backtest.md), "Funding history"), so a bottom decile can sit near zero rather than mark a crowded short. A mirror would be a second hypothesis and a second trial |
| Ties | ranked by the values strictly below | Research default, see the rule |
| Queue time only | no cancel of queued, resting or open brackets | Research default; the task asks for a filter that can only block |

## What it tests, and what it cannot

- **Tests:** whether zone longs taken when funding is in its top decile do worse than the rest. If they do, the
  filtered run's expectancy rises.
- **Cannot:** separate "no effect" from "too few trades to tell". A top-decile veto touches about a tenth of the hours
  and only the longs among them, so the removed sample will be small: a handful to a few dozen trades. Its
  mean R has a wide interval; it can show a large difference at most, never a small one.
- One bracket is open at a time, so a blocked trade can free the slot for a different one: the filtered run is not
  the baseline minus some trades. The comparison counts trades that appear in only one run.
- **Known finding, issue #179.** More than half of zone entries fill as taker (the engine re-sends an entry inside the
  zone as a stop-market order), and stops can be very tight, so fees are a large share of R. This filter does not
  change that. The results give the mean R before costs and the fees in R next to the net figure, and the number of
  entries that filled as taker.

## Real-data runs (fixed before the first run)

First fixed on 2026-12-03, before any run of this variant. Exactly two configurations, run once each, at the same
time:

1. **Filter off**, family `zone-baseline`: the same config the V02 and V08a pull requests (#159, #161) pre-registered
   as their zone baseline on this data, so the baselines are comparable: every rule switch at its spec value, the
   `daily` preset, the engine defaults, no `broker` key, funding from the fetched history.
2. **Filter on**, family `v04-funding-decile`: the same config plus `"fundingFilter": "on"`.

```json
{
  "family": "zone-baseline",
  "purpose": "V04 pair, filter off: every rule switch at its spec value, BTC-PERPETUAL, daily preset, default costs",
  "instrument": "BTC-PERPETUAL",
  "data": {"manifest": "data/deribit/BTC-PERPETUAL/1/manifest.json"},
  "fundingHistory": "data/deribit/BTC-PERPETUAL/funding.csv",
  "from": "2024-12-01",
  "to": "2025-12-01",
  "timeframes": "daily",
  "startingEquityBTC": 1
}
```

The filter-on config is the same with `"family": "v04-funding-decile"`, `"purpose": "V04 pair, filter on: ..."` and
`"fundingFilter": "on"`. `family` and `purpose` are not in the config hash.

- **Instrument and data:** BTC-PERPETUAL, the 1-minute candles and the funding history fetched with
  `--to 2025-12-01` (the holdout boundary).
- **Costs:** the simulated broker's defaults (no `broker` key), with funding charged from the fetched history.
- **Range: 2024-12-01 to 2025-12-01**, the range of the merged breadth run (PR #157,
  [backtest-portfolio.md](backtest-portfolio.md)). This replaced the first registration (2019-05-01 to 2025-12-01,
  with a 6-hour cap and this year as the fallback) on 2026-12-03, on run time alone, before any result of these
  configurations existed: the first full-range zone runs on the host that runs these were killed by a 2-hour limit
  on background commands after replaying about 2.0 of 3.4 million bars, with no result, and a full run was projected
  at about 5 hours because the cost per bar grows with the length of the run (issue #134). A one-year zone run
  (daily preset, BTC) took 159 s there (measured 2026-12-03, not reproduced by CI). Both configurations of this
  variant had been started once on the full range at 09:32 UTC under the first registration; they were stopped
  before finishing, when the range changed, and stay in the trial ledger as two abandoned trials. The full range
  moves to the follow-up issue #189, which depends on #134.
- **Which funding the deciles use.** For a decision at time t the window is the year of measures before t, so at the
  first decision (2024-12-01) it reaches back 365 days, to 2023-12-02 (2024 has a 29 February). That is past data,
  before the replay and before the holdout; the run loads the funding rows from 2023-12-01 16:00 UTC (`from` minus
  365 days and 8 hours) through the holdout guard. (The first text of this item said 2023-12-01 and 2023-11-30
  16:00, a day off; corrected after the run from the run manifest's `filter_from`. No setting changed.) The funding
  history starts in 2019, so the window is full from the first decision and the filter can act on every decision
  of the year.
- **How few vetoes one year can give.** Roughly a tenth of the hours are in the top decile of their own trailing year
  (more when funding has risen through the year, fewer when it has fallen), and only the longs decided in those hours
  are vetoed. The breadth run's one-year BTC daily leg had 351 trades in this range
  ([backtest-portfolio.md](backtest-portfolio.md)). If about half of a similar count were longs and a tenth of
  those fell in top-decile hours, the filter would remove on the order of 15 to 20 trades. That is an arithmetic
  estimate, not a measurement. A mean R over so few trades has an interval far wider than any plausible effect.
  (Added after the run: the breadth run was made before the risk limits of PR #145 existed, so its 351 trades are
  not comparable with a baseline on current master, which halted after 35; see "Results".)
- **What is reported for both, side by side,** from `npm run backtest:report` on each run folder
  (`metrics.json`, `tradelog.csv`) and from `decisions.json`: trade count; expectancy in R with its 95% weekly
  block-bootstrap interval; mean R before costs (`gross_pnl_ccy / risk_ccy`) and fees in R; the smallest edge the
  count can tell from zero ([backtest-metrics.md](backtest-metrics.md)); entries filled as taker. Then: how many
  brackets the filter blocked (records with `uid: null` in the filter-on run); how many baseline trades it removed
  (baseline trades whose `uid` is a `blockedUid` in the filter-on run) and their mean R against the mean R of the
  baseline trades it kept; and how many trades appear only in the filter-on run, with their mean R.

**What one year, or one market regime, cannot show.** Extreme funding tends to cluster in a few stretches, such as a
leveraged rally, rather than spreading evenly over the year. One year may hold only a few such stretches, so the
removed trades can come from one or two market episodes and say little about the next. One regime also cannot tell
"crowded longs do worse" from "this year's rallies ended badly". The one-year result is a description of that
year, not evidence for or against the variant in general.

## Results

**No test of the hypothesis.** Both runs were halted by the drawdown limit on 2025-01-21, about seven weeks into the
one-year range. In those seven weeks the filter vetoed 14 buy brackets, all inside a loss-streak pause when the risk
limits refused every entry anyway. So it never removed a trade that could have been taken. That is not "no
effect": the filter never had a chance to act on a trade.

**These trials predate two engine changes and are not comparable with later runs.** They were made at commit
7d7fbc7, before PR #184 (issue #179: a queued limit entry is no longer sent as a stop-market order once price is
inside its zone) and PR #207 (issue #193: one bracket per zone pair, master commit 24e1f15) merged into this branch.
Both change which entries are queued and how they fill, so every figure below describes the engine before them. They
were not re-run. Do not put them in one table with runs made on or after 24e1f15 without this note.

Run on 2026-12-03 at commit 7d7fbc7, both configurations once, each in its own run slot, with `npm run backtest`
(log kept, not `--quiet`) then `npm run backtest:report`. Trials `tr_10a38e26fa3250ec` (filter off, `zone-baseline`)
and `tr_ffecc13af09bf947` (filter on, `v04-funding-decile`) are in `eval/trials/v04-funding-decile.jsonl`, both
`finished`. Measured once on one machine; not reproduced by CI.

**The risk limits ended both runs early.** The engine's risk limits (`docs/risk-limits.md`) run in every backtest and
a config cannot turn them off. Each run log has the same six `RISK LIMIT` lines, in this order:

| Limit | Measured, threshold | Action |
|---|---|---|
| daily-loss | 3.14%, 3% | pause entries until 2024-12-23 08:00 UTC |
| loss-streak | 5 losing trades in a row, 5 | pause entries until 2024-12-27 08:05 UTC |
| loss-streak | 5, 5 | pause entries until 2025-01-02 21:23 UTC |
| loss-streak | 5, 5 | pause entries until 2025-01-05 15:28 UTC |
| daily-loss | 3.30%, 3% | pause entries until 2025-01-08 08:00 UTC |
| drawdown | 15.51%, 15% | **halt**: entries refused for the rest of the run; equity 0.8472 BTC against a high-water mark of 1.0027 BTC |

The log lines carry no time. The halt date comes from the ledger, whose last fill, the exit of the last trade, is at
2025-01-21 11:10 UTC. A loss-streak pause lasts 24 hours (`lossStreakPauseMs`), so the third pause ran from
2025-01-01 21:23 to 2025-01-02 21:23 UTC.

| Both runs cover 2024-12-01 to the halt, 2025-01-21 11:10 UTC | Filter off | Filter on |
|---|---|---|
| Trades (with an R multiple) | 35 (10 long, 25 short) | 35, the same trades |
| First and last entry | 2024-12-22 20:04, 2025-01-21 11:05 UTC | the same |
| Expectancy, mean R | -0.933 | -0.933 |
| 95% block-bootstrap interval of mean R | -1.567 to -0.661 (5 weekly blocks: the report marks it not reliable) | the same |
| Mean R before costs (gross P&L over planned risk) | -0.527 | -0.527 |
| Fees, mean R per trade (total) | 0.410 (14.36 R) | the same |
| Funding received, total R (`funding_r`) | 0.162 (about 0.005 R a trade) | the same |
| Smallest edge the count can tell from zero (95%, 80% power) | 0.682 R | the same |
| Entries filled as taker | 24 of 35 | 24 of 35 |
| Ledger sha256 | `54e92c38...5219d` | the same |
| Order requests in `requests.json` (115 `placeOrder`, 115 `cancelByLabel`, 3 `editStopOrder`; the trial record's `order_requests` counts the 115 `placeOrder` only) | 233 | 233, the same requests |

The two sides cover the same period, so the figures compare like for like. But they are the same trades, so the
comparison says nothing about the filter.

**What the filter examined before the halt.** From the filter-on run's `decisions.json`, up to the halt:

- 578 checks of 509 distinct brackets that had passed every rule. 178 of the checks were buys, on 138 distinct buy
  brackets.
- The checks fell in 217 distinct decision hours. In 17 of them the 8-hour funding was in the top decile of its
  trailing year: five hours on 2024-12-27, one each on 2024-12-31 and 2025-01-01, and ten on 2025-01-02.
- Over the 217 hours, the share of the trailing year strictly below the current measure had a median of 0.638, a
  90th percentile of 0.870 and a range of 0.043 to 0.969.
- 14 buy brackets were vetoed, all on 2025-01-02 between 09:00 and 16:15 UTC. That is inside the loss-streak pause
  that ended at 21:23 UTC, when no entry could be queued anyway.
- In the filter-off run the same 14 brackets reached the queue step and were refused by the pause. No order call
  names any of them.

After the halt the engine went on finding brackets for the rest of the year. The filter-on run recorded 7,308 more
checks and 5 more vetoes (2025-09-25), but no entry could be placed. Over the whole year, 49 of the 2,272 decision
hours (2.2%) were in the top decile.

**What this can and cannot show.** It shows only that the risk limits, not the filter, decided this year: the
rules lost about 0.93 R a trade over seven weeks (fees about 0.41 R of it, 24 of 35 entries filled as taker, issue
#179) and hit the 15% drawdown halt. It cannot say anything about vetoing crowded longs: the filter removed no
trade. Under `docs/go-no-go/preregistration.md` section 1, a halt in a test window fails a candidate (criteria A4 and
C2, "halted by drawdown"). That applies to both configurations, filter off and on. A test of the hypothesis needs a
run long enough, and rules that survive long enough, for the filter to meet trades: the full range is issue #189
(which depends on #134), and the halt is a property of the zone rules on these settings, not of this variant.

`decisions.json` records queue checks, not trades. The filter-off run has 7,899 records: 34 for the 19 brackets the
filter-on run vetoed (a bracket is recorded again each time it is found again while not in the queue) and 7,865 for
the rest. The filter-on run has 7,886: the 19 vetoes (`uid: null`) and 7,867 others. None of these differences reached
an order: the order requests and the ledger are identical. The run manifests say "tracked files modified" because the
run appends to the tracked ledger file before it writes the manifest. The trial records leave `eval/trials/` out of
that check and say `dirty: false`.

## Full research range (V04b, issue #189)

Fixed on 2026-12-04, before the filter-on run started. No code and no parameter changes: the two configurations of
"Real-data runs" above, with only the range changed back to the first registration's, 2019-05-01 to 2025-12-01,
ending at the holdout boundary. `purpose` names the range; it is not in the config hash.

- **Filter on**, family `v04-funding-decile`, run id `v04b-on`: one new run on this branch.
- **Filter off is not run again.** Its full-range config has the same config hash (`9077656d…`) and parameter hash
  (`383fcc92…`) as the reversal run of issue #187, computed with master's code at 06b2f61. That trial is cited
  instead of a repeat: `tr_a19c7420c61d42a2` (issue #187), on master 6da8ac0 plus a documentation commit. The code
  between 6da8ac0 and 06b2f61 adds V02 and this variant (both off by default, their hashes and replays pinned by
  tests), issue #168's clock-jump check (fed the simulated clock in a backtest) and evaluation code outside the
  replay. The two commits differ, so the pairing rests on that reading of the diff, and the results say so.
- **When the filter can act.** It blocks nothing until it has 7,884 hourly measures (90% of a year, `MIN_MEASURES`),
  and the funding history starts on 2019-04-30, so its first possible veto is at the decision hour 2020-03-24 05:00
  UTC (issue #189). A run halted by the risk
  limits before then gives the filter no chance to act; that is reported as it is.
- **Engine.** Both sides run with PRs #177, #184 and #207. The one-year results above were made before #184 and
  #207, so the two ranges differ in engine too and are not one table.
- **Reported:** the list in "Real-data runs" above, plus each run's halt (limit, date, equity) and pauses.

**How the run was made.** The filter-on config, `$CFG/v04b-on.json`, exactly as run:

```json
{
  "family": "v04-funding-decile",
  "purpose": "V04b pair, filter on: every rule switch at its spec value plus the funding-decile filter, BTC-PERPETUAL, daily preset, default costs; full research range 2019-05-01 to 2025-12-01 (issue #189)",
  "instrument": "BTC-PERPETUAL",
  "data": {"manifest": "data/deribit/BTC-PERPETUAL/1/manifest.json"},
  "fundingHistory": "data/deribit/BTC-PERPETUAL/funding.csv",
  "from": "2019-05-01",
  "to": "2025-12-01",
  "timeframes": "daily",
  "startingEquityBTC": 1,
  "fundingFilter": "on"
}
```

Its config hash is `813802318ff82267609ef9d159a50469c25cde80200619e0f87e9a2a440c1d75` (`family` and `purpose` are
not in it); a rerun writes it as `config_hash` in the trial's `started` record. The filter-off side is the reversal
config of [variant-zone-break.md](variant-zone-break.md), "Full research range (V03b, issue #187)", config hash
`9077656dde795d43cf890c12c403986145402a154349aa107597cdad82d12856`; its trial `tr_a19c7420c61d42a2` ran on commit
45d7464 (master 6da8ac0 plus that page's documentation commit), and that page gives its command.

`$CFG` is any folder outside the repo (`export CFG=<folder>`); the config file and the log live there, because the
run command refuses a working tree with changes or untracked files that are not git-ignored (the trial ledger aside)
unless `--allow-dirty` is given, which this run did not use. From the repo root, with the data fetched under `data/`
([benchmark-tsmom.md](benchmark-tsmom.md), "Running it"):

```bash
node --max-old-space-size=12000 scripts/backtest/run.js --config "$CFG/v04b-on.json" --run-id v04b-on \
  > "$CFG/v04b-on.log" 2>&1
node scripts/backtest/report.js runs/v04b-on --seed 1 --reps 10000
```

The halt is the log's `RISK LIMIT` lines (the log is not committed); vetoes are the records in `decisions.json`
with a `blockedUid` (reason `Funding in its top decile`). The run had a watchdog that sends `SIGTERM` after 6
hours; it took 208 s.

The veto counts come from this script, saved as `$CFG/vetoes.js` and run with the run folder and the halt time
(`node "$CFG/vetoes.js" runs/v04b-on 2019-07-22T17:04:00Z`):

```js
const fs = require('fs');
const [dir, halt] = [process.argv[2], Date.parse(process.argv[3])];
const dec = JSON.parse(fs.readFileSync(`${dir}/decisions.json`, 'utf8'));
const vetoes = dec.filter(d => d.blockedUid);
const before = dec.filter(d => d.time <= halt);
const reasons = {};
before.forEach((d) => {
    const r = (d.fundingFilter || {}).reason;
    reasons[r] = (reasons[r] || 0) + 1;
});
console.log('vetoes', vetoes.length, 'before halt', vetoes.filter(d => d.time <= halt).length,
    'first veto', vetoes.length ? new Date(Math.min(...vetoes.map(d => d.time))).toISOString() : 'none');
console.log('decisions before halt', before.length, 'by filter reason', JSON.stringify(reasons));
```

Its output:

```text
vetoes 1530 before halt 0 first veto 2020-06-02T01:00:00.000Z
decisions before halt 543 by filter reason {"too little funding history":543}
```

### Results, full range

Filter on: trial `tr_7318a8664b9eee24` (`eval/trials/v04b-funding-decile-full-range.jsonl`), finished with a clean
tree at commit 930a53a (master 06b2f61 plus the documentation commit above), all 3,464,640 bars replayed. Filter
off: trial `tr_a19c7420c61d42a2` (issue #187), not run again (above). Measured on one machine, not reproduced by CI.

**The two runs are the same run.** The filter-on broker ledger is byte-identical to the filter-off one (sha256
`8919bd1c…` in both trial records), so every figure is the same: 23 trades, 3 wins, -0.593 R net per trade (95%
weekly block bootstrap -0.954 to -0.039, 7 weekly blocks, too few to rely on), -0.49 R before fees and funding, 0
of 23 entries filled as taker, smallest detectable edge 0.849 R. Both were **halted by the drawdown limit**: the log
line is `RISK LIMIT | drawdown | measured: 15.23% | threshold: 15.00%`, equity 0.8716 BTC against a high-water mark
of 1.0281, with the last trade's exit on **2019-07-22 17:04 UTC**, after 1 daily-loss pause and 2 loss-streak
pauses. No trade happened after that. Under [go-no-go/preregistration.md](go-no-go/preregistration.md) (section 1,
"Risk limits in force during every backtest", item 2) a halt in a test window fails a candidate.

**The filter never acted while the run could trade.** Every decision before the halt (543) carries the record
reason `too little funding history` (fewer than 7,884 measures). The first veto is at 2020-06-02 01:00 UTC, ten
months after the halt; the run vetoed 1,530 brackets in all (the engine keeps queuing after a halt), none of them
before the halt.
So the filter removed no trade, there are no removed or kept baseline trades to compare, and no trade appears only
in the filter-on run.

**What this shows.** Nothing about the hypothesis. As in the one-year run (where the 14 vetoes before the halt fell in
a loss-streak pause), the risk limits ended trading before the filter could change a trade. A test of the filter
needs a run that trades in the years it can act, which the config cannot ask for. The identical ledgers also show
that, for this config, master at 06b2f61 replays exactly as 6da8ac0 did.

## Rolling back

`git revert` the pull request: it adds the module, the switch and tests; with the switch absent the engine and every
hash are master's. The trial records stay in `eval/trials/` ([eval-trials.md](eval-trials.md)); a revert does not
lower the trial count.
