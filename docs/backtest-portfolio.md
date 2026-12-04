# Portfolio runs

A portfolio run replays several **legs** in one command and reads them as one pooled result. A leg is one instrument
on one timeframe set, for example ETH-PERPETUAL on the hourly preset. This is V01c in section 8 of
[the strategy alignment plan](plans/strategy-alignment-plan.md).

Why it exists: the plan's "Sample size" paragraph says that a 3R trade has an R spread of about 1.8, so 100 trades
can only show an edge of about 0.35R, and showing a 0.1R edge takes about 1,250 trades. Breadth (V01) is the
cheapest way to get more trades without adding a parameter: run the same rules on ETH-PERPETUAL and on the hourly
timeframe set.

Backtest only: the simulated broker places no real orders and nothing talks to an exchange.

## Run one

```bash
npm run backtest:portfolio -- --config portfolio.json [--out runs] [--run-id <portfolio id>] [--quiet] \
    [--writer <name>] [--allow-dirty]
```

For a multi-month run, give Node more heap: `node --max-old-space-size=12000 scripts/backtest/portfolio.js ...`
(see "Large ledgers" in [backtest.md](backtest.md)).

```json
{
  "family": "v01-breadth",
  "purpose": "the zone rules on BTC and ETH, daily and hourly",
  "from": "2024-12-01",
  "to": "2025-12-01",
  "portfolio": {
    "id": "v01-breadth-2025",
    "legs": [
      {"instrument": "BTC-PERPETUAL", "timeframes": "daily",
       "data": {"manifest": "data/deribit/BTC-PERPETUAL/1/manifest.json"},
       "fundingHistory": "data/deribit/BTC-PERPETUAL/funding.csv"},
      {"instrument": "ETH-PERPETUAL", "timeframes": "daily",
       "instrumentSpec": "data/deribit/ETH-PERPETUAL/instrument.json", "startingEquity": 1,
       "data": {"manifest": "data/deribit/ETH-PERPETUAL/1/manifest.json"},
       "fundingHistory": "data/deribit/ETH-PERPETUAL/funding.csv"}
    ]
  }
}
```

- `portfolio.id` names the run. It may hold letters, digits, `.`, `_` and `-`, and may not start with `.`.
  `--run-id` replaces it.
- `portfolio.legs` is the list of legs, at most 99. Each leg is a run config ([backtest.md](backtest.md)) without
  `family` and `purpose`. Every other top-level key (here `from` and `to`) is shared by every leg. When a leg sets a
  key, its value replaces the shared one whole: a leg's `broker` replaces the shared `broker`, it is not merged.
- The timeframes take a preset (`daily`, `hourly`) or explicit `{"HTF", "ITF", "LTF"}`. A leg on `weekly` or
  `monthly` is refused before anything is written. The message names the missing bars (`HTF: 1W bars are not
  supplied yet`). The backtest aggregator builds `1W` and `1M` bars ([backtest-data.md](backtest-data.md), issue
  #155), but the engine's start-up check still refuses the two presets until the live connector builds them too (the
  second PR of #155).
- An instrument that the venue config does not list (only BTC-PERPETUAL is listed) needs `instrumentSpec`: the
  `instrument.json` that `npm run fetch:deribit` writes next to the data ([data.md](data.md)). Its contents are
  loaded into the normalised config, so they are part of the config hash and the trial record. `startingEquity` is
  that leg's deposit in the spec's settlement currency (default 1). A BTC-PERPETUAL leg without a spec uses
  `startingEquityBTC`, as a single run does. Only inverse contracts are accepted: the connector marks the open
  position with the inverse formula. `sizingMode: "legacy"` is refused on a leg that does not settle in BTC, because
  the old sizing reads the BTC account.
- The single-run command (`npm run backtest`) accepts `instrumentSpec` and `startingEquity` too, so any leg can be run
  alone. It refuses a `portfolio` key (`Unknown config key portfolio`). A config without the two new keys normalises
  exactly as before: the same config, the same config hash and param hash (a test pins both against master), and the
  same run files.

## What it writes

- One run folder per leg, `<out>/<portfolio id>-<leg number>-<instrument>-<preset>` (for example
  `runs/v01-breadth-2025-02-ETH-PERPETUAL-daily`). Each has the files of a single run: `manifest.json`,
  `ledger.json`, `requests.json`, `decisions.json`, `tradelog.csv`, `metrics.json`, `report.md`. The preset part is
  `custom` for explicit timeframes and `tsmom` for the benchmark.
- `<out>/<portfolio id>-pooled/` holds `summary.json`, `summary.md` and `weeks.csv`: each leg's result, the pooled
  result, and the weekly overlap.
- Run folders are never reused. A folder that already exists stops the portfolio before anything runs.

## The trial ledger

Every leg is its own trial in the ledger ([eval-trials.md](eval-trials.md), "Portfolio runs"). Its record names its
own instrument, timeframes, costs, instrument spec and data hashes. The purpose gets a suffix such as
`[portfolio v01-breadth-2025, leg 2 of 4: ETH-PERPETUAL daily]`. The order is fixed:

1. **Check every leg before anything is written.** For each leg: the config normalises, the instrument is listed or
   has a spec, the trial checks pass (family, writer, a clean tree, the ledger verifies and extends the committed
   copy), the run folder is free, the holdout guard accepts the whole load range including the warm-up, and the data
   manifest reaches back to the warm-up start. One failing check refuses the whole portfolio, and no trial is
   written. So a bad leg 3 cannot leave legs 1 and 2 run and the rest missing.
2. **Run the legs one after another, in config order.** Each leg goes through the unchanged single-run code
   (`runFromConfig`): its `started` record is written before its data is read, and a `finished` or `failed` record
   after it.
3. **A leg that fails while it runs** (a corrupt data file, a crash in the engine) is recorded as a `failed` trial
   with its `error.json`, and **the remaining legs still run**. The command then exits 1, and the pooled figures
   are not computed (`pooled.complete: false`). Running the rest is the choice here because their trials were
   checked and planned. Stopping would leave planned legs unrun, and the evidence of whether the failure is specific
   to one leg would be lost. The failed leg stays in the trial count either way.

The same portfolio config gives the same legs in the same order with the same run ids, so it gives the same set of
trials. Running it again needs a new `--out` or `--run-id`, and the ledger counts each leg as a repeat of the earlier
finished trial with the same config, code and data.

## Capital model

**Independent accounts per leg.** Each leg has its own simulated broker and its own deposit in its own settlement
currency: BTC-PERPETUAL settles in BTC and ETH-PERPETUAL in ETH. No balance, margin or position limit is shared.
There is no combined equity curve in any currency, and no figure here claims one.

## Pooling

The pooled result pools the R multiples of every leg's closed trades, ordered by exit time. R is unitless (net P&L
over the planned risk, both in the leg's settlement currency), so it can be pooled across currencies. The pooled
metrics are the same ones a single run reports, computed the same way (`computeMetrics` in
`src/backtest/metrics.js`): the trade count, the mean R with its 95% block-bootstrap interval (weekly blocks), and the
smallest edge the count can tell from zero (`min_detectable_edge_r`, 80% power). They are computed only when every
leg finished. The per-leg figures sit next to the pooled ones in `summary.md`. Text written into a `summary.md` table
cell (a leg label, an error text) has its backslash, pipe, bracket, ampersand, less-than sign and line break
escaped, so it cannot break the table or become a link or HTML (issue #308). The line that says why the pool was not
computed is escaped the same way.

What pooling R assumes, and what it does not fix:

- **Equal risk per trade.** Pooling treats one R on one leg as the same bet as one R on another. That holds only
  when every leg sizes with the same settings (the same `riskPct` of its own equity), as the legs here do.
- **Correlation is not removed.** BTC and ETH move together, and one instrument on two timeframe sets trades many
  of the same moves. The pooled count of N trades is not N independent observations. It overstates the evidence,
  and the interval is too narrow by an unknown amount. The weekly block bootstrap keeps the trades of one week
  together, but does nothing about dependence across weeks.
- **The overlap is shown, not corrected.** `weeks.csv` lists, per exit week (Monday 00:00 UTC, the ledger's
  week), each leg's trade count and R. `summary.md` gives the number of weeks with exits from two or more legs, the
  share of trades in those weeks, and for each pair of legs the correlation of their weekly R over the weeks both
  replayed. A high correlation means the legs add less evidence than their trade count suggests.

## Lookahead and determinism

- Each leg is a separate replay with its own connector, clock, data load and holdout check. No leg can read another
  leg's bars or state. The pooled result reads only the legs' closed trades, after every leg has finished.
- Tests (`__tests__/backtest.portfolio.unit.test.js`): the same portfolio config run twice gives the same per-leg
  ledger hashes, the same pooled figures and the same config hashes. Each leg's config, ledger, requests and
  decisions hashes equal those of the same config run alone through `npm run backtest`. A hand-computed ETH trade
  checks the fill prices, the maker fees, one funding charge and the P&L in ETH. The trade log, the metrics and the
  report accept the ETH account.

## Breadth runs, 2024-12-01 to 2025-12-01 (fixed before the first run)

This section was written and committed before any real-data portfolio run.

- **Hypothesis.** The unchanged zone rules have a positive expectancy in R. Breadth adds trades to test it on.
  Family `v01-breadth` (the plan's V01 row: "Breadth: the same rules on ETH-PERPETUAL and on the Hourly and Weekly
  timeframe sets"). Weekly is left out because its bars did not exist when this run was made.
- **Legs, in this order.** 1: BTC-PERPETUAL, daily preset. 2: ETH-PERPETUAL, daily preset. 3: BTC-PERPETUAL,
  hourly preset. 4: ETH-PERPETUAL, hourly preset. Portfolio id `v01-breadth-2025`.
- **Rules.** Every rule switch at its spec value: the run-config defaults (`contextRules`, `zoneDetection`,
  `freshnessRules`, `sizingMode`, `marketSetup`, `exitRules` all `spec`; `exitPlan` `plan1`, `trailMode` `off`,
  `entryMode` `limit`, `stopBufferTicks` 2, `stopBufferAtr` 0.1). No key is set, so every value is the default
  `normaliseConfig` writes out. Master does not yet carry a zone-baseline config or trial (issue #61, the as-is
  baseline report, is still open when this is written), so there was none to copy.
- **Range.** `from` 2024-12-01, `to` 2025-12-01, the same for every leg. The end is the holdout boundary. The start
  is chosen for run time, not for results. Issue #134 is open: the engine's bar and base maps grow without bound,
  and a six-week daily-preset replay already slowed from about 7,900 to about 1,100 bars per second ("Speed" in
  [backtest.md](backtest.md), "Known limits"). Replay time therefore grows faster than the length of the range, and a
  multi-year leg was expected to take hours or more. (The year took 159 s to 3,732 s per leg; see "Result".) One common year keeps the four legs on the same weeks, so their
  overlap and correlation are measured on the same calendar. ETH-PERPETUAL's later history (1-minute data from
  2019-03-14, funding from 2019-04-30, against BTC-PERPETUAL's 2018-08-14 and 2019-04-30) does not bind in this
  window: both instruments have data for the whole warm-up (93 days before 2024-12-01) and range.
- **Costs.** The defaults: `fillRule` `trade_through`, 2 ticks of penetration and slippage, `pessimistic` same-bar
  mode, resting limits fill at their own price. Fees are each instrument's own commission: maker 0.00015 and taker
  0.00035 for both. For ETH-PERPETUAL these come from its `instrument.json`, fetched 2026-12-03, and are today's
  values applied to the past ([data.md](data.md)). Funding comes from each instrument's fetched `funding.csv`
  (`fundingHistory`).
- **Equity.** 1 BTC on the BTC legs (`startingEquityBTC` default) and 1 ETH on the ETH legs (`startingEquity`
  default). Research default. R does not depend on the deposit except through rounding the size to whole contracts.
- **Data.** The 1-minute files and funding files fetched once with `--to 2025-12-01`, by their manifests' hashes,
  which every trial record holds.
- **What is reported.** For each leg and pooled: the trade count with an R multiple, the mean R with its 95%
  block-bootstrap interval, and the smallest edge the count can tell from zero. Also the weekly overlap. The result
  is stated as it is, edge or no edge. Nothing is tuned or re-run with other settings in this task. A failed or
  repeated run stays in the ledger and is named in the pull request.

### Result

**Not comparable with a baseline on current master.** This run was made before PRs #149 (T21: the odds
enhancers and the score threshold) and #145 (T24: the risk limits, which now run in every backtest and can halt
it). Its 351 BTC daily trades and mean R of -0.167 are therefore not a baseline for runs made on master after them.

One portfolio run, `v01-breadth-2025`, on commit 2003bd4 (the pre-registration commit), made on 2026-12-03. It wrote
four trials, all finished, none failed or repeated: `eval/trials/v01c-portfolio-runner.jsonl`, records 1 to 8.
Nothing else was run on real data in this task. Figures are from the run's `summary.md`. The intervals are the 95%
weekly block-bootstrap intervals of mean R. "Smallest edge" is the smallest mean R the trade count can tell from
zero at 80% power.

| Leg | Trades with R | Mean R | 95% interval | Smallest edge (R) | Equity at the end |
|---|---|---|---|---|---|
| 1 BTC-PERPETUAL daily | 351 | -0.167 | -0.332 to 0.016 | 0.262 | 0.614 BTC of 1 |
| 2 ETH-PERPETUAL daily | 134 | -0.003 | -0.325 to 0.263 | 0.443 | 0.987 ETH of 1 |
| 3 BTC-PERPETUAL hourly | 823 | -0.805 | -0.926 to -0.679 | 0.179 | 0.107 BTC of 1 |
| 4 ETH-PERPETUAL hourly | 385 | -0.313 | -0.555 to -0.104 | 0.323 | 0.552 ETH of 1 |
| Pooled | 1,693 | -0.497 | -0.622 to -0.351 | 0.194 | (no combined equity) |

**What it shows.** The unchanged zone rules lost money in this year on all four legs. ETH daily lost least: its
mean R is about zero. The two hourly legs and the pool have intervals wholly below zero. No leg shows a positive
edge. The pooled figure is dominated by BTC hourly (823 of the 1,693 trades). By the plan's yardstick, this count
could not show a 0.1R edge even if the trades were independent (the smallest edge here is 0.194R). It does show a
negative mean: the pooled interval lies wholly below zero. That interval allows for the clustering of trades within a
week (the bootstrap resamples whole weeks), not for dependence across weeks.

**Where the losses come from.** From each leg's `tradelog.csv`: the mean R before costs ("gross", gross P&L over
the planned risk) and the mean of the fees in R. Funding is under 0.002R a trade, in either direction, on every leg.

| Leg | Stop distance, median % of price | Gross mean R | Fees, mean R | Entries filled as taker |
|---|---|---|---|---|
| 1 BTC daily | 0.382 | 0.009 | 0.177 | 186 of 351 |
| 2 ETH daily | 0.449 | 0.138 | 0.141 | 85 of 134 |
| 3 BTC hourly | 0.148 | -0.231 | 0.574 | 476 of 823 |
| 4 ETH hourly | 0.295 | -0.048 | 0.265 | 254 of 385 |

On the daily legs the rules are about break-even before costs, and fees take the rest. On BTC hourly the stops are
tight (a median of 0.148% of the price, and down to about 0.01%, $8.50 to $11 on a $97,000 price, in the largest
losses), so the fees of one round trip are a large share of R: the worst trade lost 10.55R, 7.18R of it fees. A
reason is the entry order. In the replay the engine often re-places the entry as a stop-market order instead of a
limit (the entries filled as taker above), and such a fill pays the taker fee and fills at or beyond its trigger,
worse than the planned entry. The P&L arithmetic matches the broker's formulas (checked by hand on the
ETH fixture); whether the engine should take trades with a stop this tight is a question for the entry rules, not
for this task.

**Trades come in bursts.** Only 36 of the 53 weeks had any exit. 15 weeks had exits from two or more legs, and they
hold 1,260 of the 1,693 trades (74.4%). Single legs have weeks with over 100 exits (BTC hourly: 143 in the week of
2024-12-09) and then months with none. So the trades are far from independent, and the pooled count overstates the
evidence more than the cross-leg correlation suggests. The weekly R correlation between legs is small (-0.148 to
0.115), but most weeks are zero for most legs, so that estimate says little. Why the engine trades in bursts is not
examined here; it is worth a look before the next zone run.

**Why one year, and what it cannot show.** Measured wall-clock time of the four legs (the ledger's `wall_seconds`):
159 s (BTC daily), 185 s (ETH daily), 3,139 s (BTC hourly) and 3,732 s (ETH hourly). Each leg replayed the same
525,600 1-minute bars. Because the cost per bar grows with the run (issue #134), the full history (from 2018-12 for
BTC and 2019-07 for ETH) would take many times longer on the hourly preset. One year is one sample of market
conditions. It cannot show whether the result holds in the other years of the data, in a different trend or
volatility regime, or out of sample. Its 36 trading weeks are too few to separate a rule's effect from what that year
happened to do. A full-history breadth run waits for #134 (issue #174).

**The code this ran on.** The run used master as of db4bb88 plus this change. T21 (odds enhancers, #149) merged
while the run was in progress and changes the zone rules' scoring. So these trials measure the rules before T21, and
are not comparable with zone runs made after it. Master's first `zone-baseline` trials (three-month A/B runs of T21's
scoring, BTC daily, 2025-03-01 to 2025-06-01) arrived in that same merge, after this run had started, so they could
not set the settings here. They are not the as-is baseline report of #61.


## Breadth runs, full history to 2025-12-01 (V01d, issue #174, fixed before the first run)

Written and committed on 2026-12-04 (UTC), before any run of this configuration. One portfolio run, the
configuration committed as [examples/v01-breadth/full.portfolio.json](examples/v01-breadth/full.portfolio.json),
portfolio id `v01-breadth-full`, family `v01-breadth`, on master c466503 plus this documentation commit.

- **Legs, in this order** (as in the one-year run): 1 BTC-PERPETUAL daily, 2 ETH-PERPETUAL daily, 3 BTC-PERPETUAL
  hourly, 4 ETH-PERPETUAL hourly.
- **Rules: the current spec rules, not `scoringRules: "legacy"`.** No rule key is set, so every switch is at the
  value `normaliseConfig` writes out on current master, T21's scoring (#149) included. The one-year run above is not
  a comparison target either way: besides predating T21, it predates the risk limits (#145), the in-zone limit entry
  fix (#184) and one bracket per zone pair (#207), so pinning the old scoring would not make the two comparable.
  Decided before any run of this configuration.
- **Range: from the first date each leg's data allows, to 2025-12-01** (the holdout boundary). Each leg needs its
  1-minute bars for the warm-up and its funding history for the whole range, and starts on the first day that has
  both:

  | Leg | `from` | Binding data |
  |---|---|---|
  | 1 BTC daily | 2019-05-01 | Funding starts 2019-04-30 11:00 UTC, so 2019-05-01 is the first full day with funding. The 1-minute bars (from 2018-08-14 10:34) would allow 2018-11-17. |
  | 2 ETH daily | 2019-06-17 | ETH 1-minute bars start 2019-03-14 13:03 UTC; the daily warm-up then starts 2019-03-15 08:00. |
  | 3 BTC hourly | 2019-05-01 | Funding, as leg 1. The bars would allow 2018-11-16. |
  | 4 ETH hourly | 2019-06-16 | ETH 1-minute bars; the hourly warm-up then starts 2019-03-15 00:00. |

  A start before the funding history would replay months with no funding charged, which no venue had. The dates come
  from the data alone; no result of these legs existed when they were fixed. Legs 2 and 4 set their own `from`; the
  shared `from` is 2019-05-01.
- **Shared trials.** On c466503, leg 1 has the config hash and parameter hash of the shared baseline
  `tr_a19c7420c61d42a2` (issue #187), and leg 2 those of the off run's ETH leg of issue #204
  (`adbee39f…`). They are run again in this portfolio because the pooled figures come only from one portfolio run of
  all four legs; each counts as one more trial. Legs 3 and 4 (`8ae5c435…`, `ec2ded0f…`) have no earlier trial.
- **Costs, equity, data.** As in the one-year run above: default broker costs, each instrument's own commissions,
  funding from each `funding.csv`, 1 BTC or 1 ETH per leg, the 1-minute and funding files fetched with
  `--to 2025-12-01`.
- **Risk limits.** On, as in every backtest. A leg's figures are up to its first drawdown halt; each halt's limit
  and date are quoted from the run log. A halt in a test window fails a go/no-go candidate.
- **Run time.** The portfolio replays its legs one after another in one process. The first minutes of each leg give
  its replay speed, from which the leg's time is projected. A watchdog outside the repo stops the run after 6 hours;
  a stopped run stays in the ledger as abandoned trials.
- **What is reported**, per leg and pooled: the trade count with an R multiple, mean R with its 95% weekly
  block-bootstrap interval, the smallest edge the count can tell from zero, the halt and pauses, the first and last
  entry, results by year, and the weekly overlap. Nothing is tuned or re-run with other settings.

### How the run was made

From the repo root, with the BTC-PERPETUAL and ETH-PERPETUAL data fetched under `data/` ([data.md](data.md)):

```bash
node --max-old-space-size=12000 scripts/backtest/portfolio.js \
  --config docs/examples/v01-breadth/full.portfolio.json > "$CFG/v01-breadth-full.log" 2>&1
```

`$CFG` is any folder outside the repo (`export CFG=<folder>`): the run command refuses a working tree with untracked
files that are not git-ignored, so the log must not sit in it. The run read the committed config (the same file, the
same config hashes). Per-leg and pooled figures are the run's `runs/v01-breadth-full-pooled/summary.md`; gross R and
fees from each leg's `tradelog.csv` (gross R is `r_multiple + fees_r - funding_r`); taker entries from each leg's
`ledger.json` (entry fills with `liquidity` `taker`); halts and pauses from the log's `RISK LIMIT` lines, each after
its leg's `[portfolio] leg <n>` lines. The run read data manifests with sha256
`6a774aa5e10fef198f14ada2a6eaab600fbda919b613a0e36926214fa65937b1` (BTC-PERPETUAL) and
`eb267d43af8421857c293f10c97f9a33c3f13fdbc5f877dcd5a57af8a40a0f73` (ETH-PERPETUAL), recorded in each trial's
`started` record. A watchdog outside the repo would have stopped it after 6 hours; it never fired. The log is not
committed: the halt, pause and refused-bracket figures below come from it, and a rerun of the command reproduces it
(the replay is deterministic; each leg's `ledger_sha256` in its `finished` record checks that the rerun matches).

**Run time.** Timing probe: the BTC hourly leg replayed 1.0 million bars in its first 5 minutes, which projected about
15 minutes for its 3.46 million; it took 26, because the replay slowed in the later years. The legs took 328 s, 280 s,
1,578 s and 1,307 s (`wall_seconds`), 58 minutes in all; the one-year hourly legs before PR #177 took 3,139 s and 3,732
s for a seventh of the bars.

### Result, full history

One portfolio run on commit dfbf8fb (master c466503 plus the documentation commit above), made on 2026-12-04
(UTC). Four trials, all finished with a clean tree: `eval/trials/v01d-breadth-full-range.jsonl`. Measured on one
machine, not reproduced by CI. Not one table with the one-year result above, which used other rules on another
engine.

**Every leg was halted by the drawdown limit in 2019.** Each leg has one `RISK LIMIT | drawdown` line and no other
halt; no trade happened after 2019-09-15, so 2019-10 to 2025-11 is untested by this run. Under the go/no-go rules a
halt in a test window fails the candidate.

| Leg | Trades (wins) | Weeks with an exit | Entries | Halt (drawdown, after the exit on) | Pauses before it | Gross R | Fees R | Mean R (net) | 95% interval | Smallest edge |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 BTC daily | 23 (3) | 7 | 2019-06-04 to 2019-07-22 | 2019-07-22, 15.23%, equity 0.872 BTC of a 1.028 peak | 2 loss-streak, 1 daily-loss | -0.490 | 0.104 | -0.593 | -0.954 to -0.039 | 0.849 |
| 2 ETH daily | 65 (16) | 12 | 2019-06-28 to 2019-09-15 | 2019-09-15, 15.06%, equity 0.909 ETH of a 1.070 peak | 5 loss-streak, 1 daily-loss | -0.119 | 0.147 | -0.266 | -0.766 to 0.172 | 0.679 |
| 3 BTC hourly | 30 (2) | 4 | 2019-05-02 to 2019-05-23 | 2019-05-23, 15.24%, equity 0.848 BTC of a 1.001 peak | 4 loss-streak | -0.779 | 0.271 | -1.053 | -1.497 to -0.744 | 0.588 |
| 4 ETH hourly | 39 (7) | 4 | 2019-06-16 to 2019-07-03 | 2019-07-03, 15.17%, equity 0.882 ETH of a 1.040 peak | 4 loss-streak, 2 daily-loss | -0.367 | 0.227 | -0.586 | -1.254 to -0.151 | 0.807 |
| Pooled | 157 | 19 | 2019-05-02 to 2019-09-15 | every leg halted | | | | -0.544 | -0.829 to -0.259 | 0.409 |

Mean R is net of fees and funding: net = gross - fees + funding, and mean funding was under 0.008 R a trade on every leg
(single trades reached 0.084 R either way). Results by year are 2019 only on every leg. No entry filled as taker (0 of
157 entry fills; PR #184). Leg 1 is the shared baseline's configuration and its broker ledger is byte-identical to
`tr_a19c7420c61d42a2` (`8919bd1c…`); leg 2's is byte-identical to the issue #204 off run's ETH leg (`02bd46af…`).

**Refused brackets.** The log has `ERROR buy bracket refused: target X is not above entry Y` (or the sell form) lines:
1,549, 1,785, 3,432 and 3,618 on legs 1 to 4, from 432, 532, 1,060 and 1,165 distinct target and entry pairs (the engine
re-decides a waiting zone at every bar). Before each leg's halt there were only 6, 88, 39 and 15 such lines (2, 29, 15
and 7 distinct pairs); the rest come after it, when the engine keeps deciding but the halt refuses every entry. They are
the wrong-side bracket guard of the spec rules (`checkBracketSides` in `src/engine/tradeplan.js`;
[architecture.md](architecture.md), "What to watch under the spec detection"): a bracket whose opposing-zone target is
not beyond its entry has no reward, so it is never sent. No such bracket is among the 157 trades, and none could be a
trade under the rules; the guard runs the same way in every zone run on master.

**Weekly overlap.** 19 weeks had a trade exit; 6 had exits from two or more legs, holding 70 of the 157 trades
(44.6%). The BTC hourly leg (May 2019) shares no week with any other leg; the other pairs share 2 to 5 weeks, too
few for the weekly correlations in `summary.md` (-0.115 to 0.341) to mean anything.

**What it shows.** In the weeks each leg traded before its halt, the zone rules lost money on every leg, before and
after costs. These figures are biased low by construction: each leg's sample stops at its first 15% drawdown, a stopping
rule triggered by losses, so a mean R up to that point is not an unbiased estimate of the rules' expectancy, and the
weekly bootstrap does not correct for it. Three of the four interval tops and the pooled one lie below zero (ETH daily's
holds zero), but the intervals rest on 4 to 12 weeks per leg and 19 pooled, and on that stopped sample, so they support
no inferential claim about the rules. No leg shows an edge before its halt. The evidence is short: 157 trades between
2019-05-02 and 2019-09-15 (19 weeks with an exit), every leg stopped by the drawdown limit within four months of its
start, and BTC and ETH trading the same moves. The full history does not answer the question #174 asked (does the
one-year result hold in other years): with the risk limits on, as they always are, no leg reached 2020.
