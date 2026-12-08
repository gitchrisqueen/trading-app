# Baselines: random entry and buy-and-hold

A profitable backtest proves little on its own. With a 3-to-1 target, random entries in a trending market can look
good too. So every strategy run is compared with two baselines
([plan](plans/strategy-alignment-plan.md), sections 6 and 8):

- **Random entry** asks: *is the entry rule worth anything, given the same stops, targets, costs and trade count?* The
  strategy passes this baseline only if its expectancy beats the 95th percentile of the random runs.
- **Buy-and-hold** asks: *would simply holding have done better?*

Which of them a run gets depends on whether it has trades with an R multiple:

| The run | Random entry | Holding | Section |
|---|---|---|---|
| Has trades with an R multiple (a zones run) | Yes | Buy-and-hold on return and drawdown | [Random entry](#the-random-entry-null-model), [Buy-and-hold](#buy-and-hold) |
| Has none: a trend benchmark (no stop, so no R), or a run that took no trade | **Does not apply** | Holding on the risk-based metrics | [A run with no R trades](#a-run-with-no-r-trades) |

Any run of any strategy gets a comparison from the same command. Read `random_entry_applies` in `baselines.json` before
reading `random_entry`: it is `false` for the second row, and `random_entry` is then `null`.

Backtest analysis only: nothing here places an order or talks to an exchange. The engine, the fill rules, the trade
log and the metrics are unchanged; the baselines read a finished run folder (`docs/backtest.md`) and reuse
`src/backtest/tradelog.js` and `src/backtest/metrics.js` (`docs/backtest-metrics.md`).

```bash
npm run backtest -- --config my-config.json --run-id try-1
npm run backtest:report -- runs/try-1                    # optional: the full report first
npm run backtest:baselines -- runs/try-1                 # 1,000 seeds, master seed 1
npm run backtest:baselines -- runs/try-1 --seeds 5000 --seed 7 --risk-fraction 0.005
# a multi-year run with funding history: the npm script adds no heap flag, so give Node one directly
node --max-old-space-size=12000 scripts/backtest/baselines.js runs/<id>
```

| Option | Default | Meaning |
|---|---|---|
| `--seeds N` | 1,000 | Random runs. More seeds shrink the Monte Carlo error of the percentile, not the strategy's own uncertainty |
| `--seed S` | 1 | Master seed. The N seeds of the runs are derived from it and listed in `baselines.json` |
| `--risk-fraction F` | engine `riskPct` (0.01) | The fixed share of equity risked per trade, for the strategy's own return and drawdown beside buy-and-hold. The run manifest does not record `riskPct`; the default is the engine's value at the commit you run this on. Above 0.02 (the engine's cap) is refused |

The command writes `baselines.json` and puts a "Baselines" section into the run's `report.md`, between
`<!-- baselines:start -->` and `<!-- baselines:end -->` markers. Running it again replaces that section and leaves the
rest of the file alone; with no `report.md` it creates one that holds only the section. `npm run backtest:report`
rewrites `report.md` and drops the section, so run the baselines after it. The same seed gives the same files.

**It refuses a run folder whose hashes do not verify.** It recomputes the sha256 of the config, `ledger.json`,
`requests.json` and `decisions.json` and compares each with `manifest.json`, and it hashes the data manifest named in the
config and compares that with the run's record. A mismatch is an error, and so is a hash the manifest does not hold
(the file cannot be verified). A run from before the decision record, which has neither the file nor its hash, is still
read. The bars are then loaded through the holdout guard (`docs/eval-holdout.md`, purpose `research`), which also checks
each CSV file against the data manifest. The manifest itself is trusted: anyone who can edit the folder can edit it too
(`docs/backtest-metrics.md`). When the run took its funding from a history file (`fundingHistory`), the hold-only path
also hashes that file and compares it with the sha256 the run recorded (`data.funding.sha256`), and reads it through the
holdout guard for the replay range only.

**Large ledgers.** The ledger is read and hashed one element at a time (`readLedger`, over `src/backtest/jsonarray.js`,
the reader the run command and the report use), and never as one string: a multi-year run that holds a position books a
funding row on every 1-minute bar, about 2.9 million rows and several hundred megabytes for the trend benchmark over
2019 to 2025, which is longer than the longest string Node can build. The hash is that of `JSON.stringify(ledger)`, the
one the run wrote, so a run that fits in one string verifies exactly as before. One array of rows is still built: the
funding rows, nearly all of such a ledger, are cut to the six fields the trade log and the risk metrics read (`type`,
`time`, `amount`, `equity`, `currency`, `instrument`), and every other row is kept whole. That array needs heap in
proportion to the row count, so for a multi-year run use the `node` line above, which gives Node the same
`--max-old-space-size=12000` the run command takes (`npm run backtest:baselines` passes no heap flag; `NODE_OPTIONS` works
too). If the heap runs out, Node aborts with "JavaScript heap out of memory" and the command prints no `[baselines]`
line; nothing has been written by then (the files are written only after the whole computation), so re-run with the flag.
The memory and time of a full multi-year ledger were not measured for this change (the test suite proves the reader on a
ledger made of 60,000 funding rows and on read sizes down to one byte, and that the whole-file read is never used).
`requests.json` and `decisions.json` are still read whole: they hold one record per order call and per decision (one a day
for the trend benchmark), not one per bar.

## The random-entry null model

For each of N seeds the model builds one random version of the strategy's run:

| Taken from the strategy | How |
|---|---|
| Trade count, long count, short count | The trades with an R multiple (the trades in `metrics.json`) |
| Stop distance and target | Resampled with replacement, per side, from the strategy's own trades: the stop distance as a share of the planned entry price, and the target as a multiple of the stop distance (price-R). A share, so a distance carries over to a random time at another price level |
| Time limit | See below |

| Random | How |
|---|---|
| Entry time | Uniform over the decision bars of the run's replay window `[from, to)` whose next bar follows with no gap in the data |
| Order of the trades | Shuffled, so one side is not always placed first |

Everything else is the run's own: the instrument, the date range, and the fill and cost settings in the manifest
(`fillRule`, `penetrateTicks`, `slippageTicks`, `restingGapFill`, `makerFee`, `takerFee`, `fundingRate8h`).

**One position at a time.** A strategy's trade log is flat to flat by construction (one net position per instrument),
so its trades never overlap. The baseline keeps that: a drawn entry is redrawn while its entry bar lies inside a trade
already placed or its trade would run into the entry of one. If 1,000 draws cannot place a trade, the run stops with an
error that says the window cannot hold that many trades; it never thins the count silently.

**The trade, bar by bar** (`simulateTrade` in `src/backtest/baselines.js`). The decision is taken at the close of bar `d`;
that close is the planned entry price `E`. The stop is `E` less or plus the drawn stop share (to the tick, at least one
tick); the target is the drawn multiple of that distance beyond `E`.

| Step | Rule (as in `docs/backtest-simbroker.md`) |
|---|---|
| Entry | A market order, eligible on bar `d + 1`. It fills at that bar's open plus (buy) or minus (sell) `slippageTicks` ticks, at the taker rate |
| Entry bar | The stop and target are placed once the entry fills. Only the stop can fill on the entry bar, if the bar traded at or through it, at the stop price less (long) or plus (short) the slippage. When the entry bar opened at or through the stop (a gap), the stop fills at the open less (long) or plus (short) the slippage, never at its own price beyond the market (issue #197). A target never fills on its entry bar |
| Later bars | The stop comes before the target. A stop fills at the worse of the stop and the open, then the slippage, at the taker rate. The target is a resting limit: it fills when the bar trades through it by the fill rule's depth, at its own price, at the maker rate. A limit that was marketable on arrival (the entry bar closed at or beyond the target) and meets a bar that opens through it takes liquidity at the open less the slippage, never worse than its price, at the taker rate. `restingGapFill: open` fills a resting limit at the open instead |
| Funding | On every bar after the entry bar through the exit bar, on the position held at the bar's open, valued at the open, at the constant `fundingRate8h` (zero when the run did not model funding) |
| Data end | A trade still open after the last bar is marked at the last close with a pretend taker exit fee, flagged `end_of_run`, as in the trade log |
| R | `(gross P&L - fees + funding) / planned risk`, planned risk being the distance from `E` to the stop in coin (`1/stop - 1/E` for an inverse contract). The same definition as the trade log (`docs/backtest-metrics.md`) |

**Sizing.** R does not depend on the position size: the planned risk is measured on the amount entered, so size cancels
from numerator and denominator. The engine sizes from the stop distance and `riskPct` (`src/engine/sizing.js`); that
changes how many contracts a trade holds and nothing in R, so the random trades of an inverse run are simulated per
unit of size and no sizing is applied. What sizing would change is whether a trade is skipped for being below the
minimum size, which does not happen at a realistic equity. A futures run does size: each draw is rounded down to whole
contracts, and a draw that sizes to zero is skipped and redrawn (see "Whole contracts" under "A CME futures run"). A run made with `sizingMode: "legacy"` is read the same way, with a warning.

**No breakeven or trailing rule.** The baseline exits only on the stop, the target, the time limit or the end of the
data. The run config has no preset-plan setting yet (task T23), so there is no plan to copy. The engine does trail a
stop one R at a time today: if any of the strategy's trades exited on such a stop (`breakeven_stop`, `trail_stop`),
`baselines.json` and the report warn that the comparison is the strategy with its stop management against random
entries without it.

**The time limit.** The engine has no time stop, but its trades did end. The baseline's limit is the longest holding
time among the strategy's completed trades (those not open at the end of the run), at least one minute. A baseline trade
still open when it is reached is closed by a market order sent after the bar before entry time plus the limit; it fills
at the open of the bar at that time, less or plus the slippage, ahead of the stop and the target, so no baseline trade
is held longer than the strategy's longest. It is an observed bound, not a rule the strategy has. It stops a random
entry in a range from sitting open for weeks, and it truncates a random trade the strategy would never have been
allowed to hold that long. `baselines.json` states the limit in minutes (`max_hold_minutes`) and the share of random
trades that left on it (`diagnostics.exit_mix.time_limit`).

**The scan equals the broker.** `simulateTrade` is a direct bar scan, because the broker replaying 1,000 seeds of a
multi-year run would take far too long. `__tests__/backtest.baselines.unit.test.js` proves it gives the broker's result:
it drives 300 random trades through `SimBroker` itself (five fill and cost settings, 60 trades each: the defaults;
`touch` fills with no slippage; `penetrate_n` with 5 ticks of slippage and other fees; a resting gap fill at the open
with positive funding; a time limit with negative funding), the way the run loop does, and compares the exit reason, the
exit bar, both fill prices, R, fees in R and funding in R. The test also asserts that the series produced gaps through
stops, targets taken as a taker, trades open at the end, and time-limit exits. The scan implements the `pessimistic`
same-bar mode and an inverse contract; that proof is for inverse contracts only. A CME futures root (below) is also
accepted, and its scan is proven equal to the futures run's own broker (`FuturesBroker`, its roll booking and its
resting-order shift) by `__tests__/backtest.baselines.futures.diff.unit.test.js`: 300 random linear trades in 5
variants, with rolls inside trades, comparing the same fields. A run with `sameBarMode: ohlc_path` or a linear contract of any other kind is refused
with a message.

### A CME futures run (ES, NQ, GC)

A run with `cmeFutures` ([futures-run.md](futures-run.md)) gets the same random entry on its own contract, in USD:

- **Bars.** The held contract's own raw bars, rebuilt over the run's load range (so the roll schedule is the run's)
  through the futures read guard, as the report reads them. Orders and fills are on raw prices; so are the random trades.
- **Costs.** `settings` holds the tick size and the USD per point of one contract (`contractSize`: ES 50, NQ 20, GC
  100), the fee in USD per contract per side (`cmeFutures.feePerSideUsd`, the same for a market and a resting fill) and
  the slippage in ticks (`broker.slippageTicks`), both stated by the run's config and never defaulted. There is no
  funding and no rate fee. The pre-registered values are in [the futures pre-registration](go-no-go/preregistration-futures.md),
  section 5; a doubled-cost run states its own.
- **A trade.** Gross P&L is points times `contractSize`; fees are `feePerSideUsd` on every fill; the planned risk is
  the distance from the planned entry to the stop times `contractSize`. R is as before, so it does not depend on the
  number of contracts.
- **Whole contracts.** The run rounds its size down to whole contracts. So does the baseline: each draw is sized by the
  engine's own `positionSize` (spec mode) on the run's deposit (`startingEquity`, USD 1,000,000 in the pre-registration)
  at the engine's risk share (`--risk-fraction`, default 1%), with the run's fee as a share of the notional, the stop
  slippage and the 3x leverage cap. A draw that sizes to zero contracts is skipped, as the run skips a trade it cannot
  size, and redrawn (its stop and target too, since the size follows the stop distance). The count is
  `diagnostics.zero_contract_draws` and its share of all draws `zero_contract_draws_share`, with a warning when it is
  not zero. The size uses the deposit, not the account as it stands at each entry, so it is exact only while the account
  is near the deposit and a trade is far above one contract (tens of contracts on USD 1,000,000). A run that sizes with
  `riskSizing` is approximated with the fixed risk share, and a warning says so.
- **Rolls.** A random trade open across a roll follows the run's roll rule (`rollFills`, futures-run.md): two fills,
  closing the old contract and opening the new one at the roll's two prices, each moved `slippageTicks` against the
  trader and charged the fee. Its stop and target move by the roll's difference, as the run's resting orders do. This is
  checked by hand-worked rolls and by a differential test: 300 random trades on synthetic bars, with rolls inside them,
  through the scan and through the run's own broker (`FuturesBroker`, its `bookRoll` and `shiftResting`), comparing the
  exit reason and bar, both fill prices, R and the fees in R. A decision on the last bar before a
  roll is not drawn, because its entry would fill on another contract.
- **Slippage on a resting target.** A target that fills at its price pays none, as the pre-registration says. The one
  exception is the broker's rule for any run: when the bar right after entry opens through the target and the entry bar
  closed at or beyond it, the order was marketable on arrival, takes liquidity at max(T, open - slippage) for a long
  or min(T, open + slippage) for a short, and pays the taker slippage. Any other bar that opens through the target fills
  at T (or at the open under `restingGapFill: open`) with no slippage.
- **Bars with a gap.** A decision bar needs the next minute to exist, so no random trade enters across the daily halt or
  a weekend, but a trade already open may be held across one, as the run's may.
- **No holds.** `buy_and_hold` and `strategy_beside` are `null` for a futures run, with `buy_and_hold_reason` saying why:
  the coin-margined holds do not apply, and the futures pre-registration asks for random entry only. A futures run
  with no R trade gets `random_entry_applies: false`, the reason, and no risk-based block.
- **Not changed.** An inverse run (BTC perpetual or dated) reads the same bars, with the same settings, rolls none, and
  writes the same `baselines.json` byte for byte.

### The two entry models

Primary (`random_entry`): the market entry above. The strategy enters with limit orders at the zone edge, which fill
at the limit price at the maker rate (or as a taker, with slippage, when marketable on arrival). The random trades pay
the taker rate and the slippage on every entry, so the random runs carry an entry cost the strategy mostly does not.
That makes the null worse than a strategy with the same entries would face, and it flatters the strategy's percentile
by the entry-cost gap. `diagnostics.mean_fees_r_per_trade` shows the fees the random runs paid. To bound the effect, the
command also runs the same seeds with an entry that is cheaper than any market order the broker would fill
(`random_entry_entry_cost_bound`): the next open itself at the maker rate, no slippage. It is not a broker rule and
not reachable live. A strategy that clears the 95th percentile of this bound as well does not owe its pass to the
entry-cost gap. The two runs use the same seeds and the same drawn stop and target specifications; placements agree only until the
first overlap rejection, because the two entry models exit on different bars.

## What it controls for, and what it does not

Controlled for:

- the number of trades, and their long and short counts;
- the stop distances and the targets (so the reward-to-risk is the strategy's);
- the costs: the same fees, slippage, fill rule and funding setting, through the broker's rules;
- the one-position-at-a-time rule, and a time limit no longer than the strategy's longest hold;
- entry timing: it is drawn uniformly, and nothing about *when* the strategy entered is used.

Reported, not matched: **exposure**, the share of the window in a position. The report prints the strategy's
(`strategy.exposure`) next to the random runs' mean (`diagnostics.mean_exposure`), and `warnings` says so when they differ
by more than a factor of 1.5 either way. A strategy that sits in a position much longer or shorter than random trades do
is compared with trades of another duration.

Not controlled for, and what each can do to the reading:

- **The stop distances may carry information.** They are the strategy's, resampled. A zone's width tracks the
  volatility when it was formed; a random time at another volatility gets a stop that does not fit it. That can make the
  random trades lose more or less often than a stop sized for the moment would. The baseline tests the entry timing and
  the entry price given these distances, not the distances.
- **The time limit comes from the strategy's exits.** It is an outcome-derived bound (above), the only place the
  strategy's results touch the baseline.
- **Entry price quality.** The strategy buys at a zone edge on a retest; the baseline buys at a random price. A random
  entry has no pullback to a level. The entry-cost bound shows the size of the fee and slippage gap; it does not model a
  limit order resting in the book.
- **Trending and ranging regimes, time of day, and day of week.** Entry times are uniform, so the random trades see the
  mix of regimes the window holds. A strategy that trades only in one regime is compared with trades from all of them.
- **Direction.** The long and short counts match, but the random longs are not placed in the up-moves. In a strongly
  trending window the strategy's side counts alone can make it look good; the random runs have the same counts, so this
  is controlled in expectation.
- **The number of variants tried.** One strategy against one null. Choosing the best of many variants inflates every
  percentile; the trial ledger, the deflated Sharpe ratio and Hansen's SPA test are later tasks (plan section 8).
- **The strategy's own sampling error.** The percentile compares one strategy sample with the distribution of random
  samples of the same size. The confidence interval of the strategy's expectancy is in `metrics.json`.
- **Engine defects, funding and the broker's known biases** apply to both sides alike (`docs/backtest-simbroker.md`,
  "Known biases"), so they cancel in the comparison but not in either absolute number.

## How to read the percentile

For each of expectancy in R, profit factor and maximum drawdown in R (the functions in `metrics.js`), `baselines.json`
holds the strategy's value, the mean, standard deviation and the 5th, 50th, 95th and 99th percentiles of the random runs,
and where the strategy sits.

- **`beaten_fraction` / `percentile`**: the share of random runs the strategy beats, a tie counting half. Higher is
  better for expectancy and profit factor; lower is better for drawdown, so the strategy beats a run whose drawdown is
  larger. A percentile of 97 means 97% of random runs did worse.
- **`mc_se` and `ci95`**: the Monte Carlo error of that share with N runs, the binomial standard error
  `sqrt(p (1 - p) / N)` and the Wilson 95% interval. With 1,000 seeds a share near 95% has a standard error of about 0.7
  points (a 95% interval of about plus or minus 1.4). They describe the finite number of seeds. More seeds narrow them; they do not narrow the strategy's own
  uncertainty.
- **`p_value`**: the one-sided Monte Carlo p-value `(1 + runs at least as good as the strategy) / (N + 1)` (Phipson and
  Smyth, 2010). It is never 0: with 1,000 seeds the smallest is about 0.001. It is not corrected for the number of
  variants tried, nor for there being three figures: only expectancy gates `passes_p95`; the profit factor and drawdown
  figures are context.
- **`distribution.p95_ci95` and `p99_ci95`**: an order-statistic 95% interval for those percentiles, from the ranks
  `N q -/+ 1.96 sqrt(N q (1 - q))`. It is how far the estimated 95th percentile itself could be off.
- **`passes_p95`**: the strategy's expectancy is above the estimated 95th percentile of the random expectancies. This is
  the plan's go/no-go test (section 6, item 2). **`passes_p95_upper_ci`**: it is also above the top of that percentile's
  interval, so a pass is not an artefact of the seed count. Read both. A strategy that passes the first and not the
  second is a borderline case; add seeds.
- A profit factor is undefined in a run with no losing trade. Those runs are left out of the profit-factor distribution
  and counted (`runs_without_value`); if the strategy's own is undefined there is no placement for it.
- Fewer than about 30 trades make the distribution of the random mean wide and the verdict weak; the report carries the
  small-sample warnings of `docs/backtest-metrics.md`.

## Buy-and-hold

Over the same bars (the replay window), net of the run's fees and funding setting. For an inverse perpetual, "holding"
has two readings, and both are reported:

| Reading | Definition | In USD | In the coin |
|---|---|---|---|
| `hold_coin` | Own the starting equity in coin from the first bar's open to the last bar's close. No contract, no fee, no funding | Follows the price: return `last close / first open - 1`, drawdown from the closes | Return 0, drawdown 0, so no return-to-drawdown ratio |
| `perpetual_long` | A constant coin-margined long of fixed USD size `N` = the starting equity at the first open, rounded down to the contract size, collateral the starting coin. Bought at the first open plus `slippageTicks` ticks at the taker rate; closed at the last close with a taker fee (no slippage; the trade log's end-of-run mark). Funding on every bar after the first, at the run's constant rate | Coin equity times the close | Coin equity `E + N (1/entry - 1/close) - fees + funding` |

The profit of a long inverse position is `N (1/entry - 1/exit)` coin, which is concave in the price: a fixed-USD long
loses more coin when the price falls than it gains when it rises by the same amount. The account's collateral is the
coin itself, so in USD terms the account is long the coin and long `N` dollars: its USD delta is about twice that of
`hold_coin`. Neither reading is "the" buy-and-hold for a coin-margined contract; a reader who wants to know whether
holding the coin would have done better should read `hold_coin` in USD and the strategy's coin return, and a reader who
wants the like-for-like perpetual exposure should read `perpetual_long`.

Each row has the total return, the maximum drawdown and the return-to-drawdown ratio (total return divided by maximum
drawdown; null when the drawdown is 0). Drawdowns use the 1-minute closes and count the opening value as a peak. An
intrabar low is not used. A spot purchase fee for `hold_coin` is not modelled. Hand-computed examples, including an
inverse long with a fall to 8,000 and a rise to 12,500, are in the test file.

**The strategy beside it** (`strategy_beside`), so the comparison is on one page:

- `fixed_fraction`: an account that risks the run's fixed fraction of equity per trade, compounding
  (`equity x (1 + f x R)` per trade, `drawdownPct` of `metrics.js`), in coin with the drawdown on closed trades; and the
  same coin equity valued in USD at the close of each trade's exit bar (closed-trade points and the end only), the
  collateral being the coin. Its drawdown is on closed trades only (`drawdown_basis`): equity is not marked inside a
  trade, while the buy-and-hold rows use every 1-minute close. The strategy's drawdown is therefore understated and its
  return-to-drawdown ratio is an upper bound; the report labels that row. It is not a forecast of the engine's own
  account (the engine's size follows the stop and the odds-enhancer score, not a fixed fraction).
- `actual_account`: the run's own account, from the deposit to the account total at the end, open trades marked, in coin
  and in USD at the first open and the last close.

## A run with no R trades

A trend position has no stop, so it has no planned risk and no R multiple (`docs/benchmark-tsmom.md`). The command used to
refuse such a run. It now writes the comparison that does not need R. A run that took no trade at all gets the same.

**What "does not apply" means.** The random-entry baseline copies three things from the strategy's trades: how many there
are, their stop distances and their targets in R. With no R trade there is nothing to copy and nothing to compare, so no
random run is made, and there is no random-entry verdict, not even a failed one. The file says so
(`random_entry_applies: false`, `random_entry_reason_code`: `no_r_trades` or `no_trades`, `random_entry_reason`: the
sentence), `random_entry` and `random_entry_entry_cost_bound` are `null`, the report section has a "Random entry" heading
with "Does not apply" and the reason, the first warning repeats it, and the console prints it first. Do not read the
absence as a pass.

**What is compared instead.** The risk-based metrics (`docs/backtest-metrics.md`, "Risk-based metrics") of the strategy
and of the holds, over the run's own daily points: `from`, each daily boundary inside the window (Deribit's 08:00 UTC,
the venue's `barOffsetsMinutes`), and `to`, each marked at the last 1-minute bar that closed at or before it. The figures
are daily returns, annualised return, annualised volatility, the Sharpe ratio with its standard error (risk-free rate 0),
the maximum drawdown and the annualised return over the maximum drawdown, each from `seriesMetrics` in
`src/backtest/riskmetrics.js`; the strategy's row is `computeRiskMetrics`, the same object `npm run backtest:report`
writes as `risk_based`. No formula is written a second time here.

| Row | What it is | Leverage | Funding |
|---|---|---|---|
| `strategy` | The run's own account, from its ledger | Its own | Its own (in the ledger) |
| `hold_coin` | Own the starting equity in coin throughout. **USD view only**: in coin its return and volatility are 0 by definition, so it has no coin row | 1x the equity in coin, no contract | None: it is not a contract |
| `constant_long_1x` | A constant coin-margined long of fixed USD size: 1x the starting equity at the first open, rounded down to the contract size, collateral the starting coin. Bought at the first open plus `slippageTicks` at the taker fee, never sold (the run's own open position is not sold at the end either, so no exit fee on either) | 1x at the start; it drifts with the price, as an inverse contract's does | The run's: history entry in force, else the constant `fundingRate8h` |
| `constant_long_matched` | The same long sized to the strategy's average gross leverage over its daily points (`average_gross_leverage`), so both carry the same exposure on average | The strategy's | The run's, as above |

These are the holds the trend benchmark was compared with in its pull request (holding the coin, a constant long at 1x,
and a constant long at the benchmark's own average leverage), now computed by the command. The `perpetual_long` row of the
R path is not used here: it closes at the last close with a taker fee, which the strategy's own open position does not
pay, so on this path every row ends unsold. When the strategy's average leverage is zero (it never held a position at a
daily point) or under one contract at the starting equity, there is no matched row and `holds.constant_long_matched.not_shown`
says why.

**Funding.** Funding is charged on every bar after the first, on the position held at the bar's open valued at the open
(`-rate x (notional / open) x (1 minute / 8 hours)`), the broker's rule. The rate is the last history entry at or before
the bar, else the constant `fundingRate8h`; an entry applies until the next one. The history file is the run's own
(`fundingHistory`), checked against the sha256 in the manifest. An hour missing from the file is a gap: the previous
rate carries across it, as the simulated broker does, and the file's `risk_based.funding` block counts the gaps and the
longest one (`gaps`, `largest_gap_hours`) and a warning names them. A file that starts after the window opens or ends before
it closes is warned about too (the constant rate applies before the first entry, the last rate after the last), and a file
with no entry inside the window is called out. With no history and no constant rate the holds pay no funding, and the
warning says the run did not model it.

**Two currencies, never side by side.** `risk_based.views.settlement` is in the settlement currency (BTC for
BTC-PERPETUAL: equity in coin). `risk_based.views.usd` values the same accounts at the daily close in USD (the point
before the first bar has closed uses the first open). A BTC-margined account is also long its BTC collateral, so in USD
every row carries that exposure, and its volatility and drawdown sit near those of holding the coin; in coin they do not.
The two views answer different questions (a trend rule is judged in coin, a person holding coin may judge in USD), and
the report prints them as two tables, each headed with its currency and the sentence that the two are not comparable. Do
not read a coin figure against a USD figure.

**Reading the Sharpe ratios.** The standard error assumes independent daily returns, which they are not, and a few years of
daily returns give a standard error near 0.4. A gap of less than about two standard errors between two rows cannot be told
from noise. With fewer than 30 daily returns the warnings say so.

**Mixed runs.** A run with some trades that have R and some that do not (an entry the engine placed with no matching
bracket, for instance) is a zones run: the trades with R get the random-entry baseline and buy-and-hold exactly as before,
and a warning says how many trades have no R and are left out of them. Their effect on the account is in the risk-based
metrics of `npm run backtest:report`.

**Open positions.** A position still open at the end is marked at the last close with no exit fee, in the strategy's
equity and in the holds alike (`strategy.open_at_end` counts such trades, and a warning names them).

The go/no-go's criterion D1 compares a strategy with `constant_long_1x` over its out-of-sample span (the `perpetual_long` of the pre-registration, section 4D): [eval-risk.md](eval-risk.md).

## Output: `baselines.json`

| Key | Contents |
|---|---|
| `version`, `run_id`, `config_sha256`, `ledger_sha256` | Which run, verified |
| `window`, `settings` | Replay window and bar count; the fill and cost settings the scan used |
| `random_entry_applies`, `random_entry_reason_code`, `random_entry_reason` | `true`, `null`, `null` for a run with R trades. `false`, `no_r_trades` or `no_trades`, and the sentence that says why, for a run with none. Added by issue #146 |
| `strategy` | Trades, longs, shorts, expectancy, profit factor, maximum drawdown in R, exposure, fees in R per trade, exit mix. For a run with no R trades only `trades`, `trades_with_r` (0), `open_at_end` and `exposure` |
| `random_entry` | The primary model: `trades_per_seed`, `resampling_pool_size`, `max_hold_minutes`, `master_seed`, `seeds_count`, `seeds`, and `expectancy_r`, `profit_factor`, `max_drawdown_r` each as `{strategy, orientation, runs_with_value, runs_without_value, distribution, placement}`; `passes_p95`, `passes_p95_upper_ci`; `diagnostics` (mean exposure, mean fees in R per trade, exit mix, draws per trade); `warnings`; `weekly_mean_r` (`{week_start, values}`: the mean over the seeds of net R per exit week, bucketed as the trial ledger buckets the strategy's `weekly_r`, trades open at the end left out; the benchmark of the SPA test, [eval-stats.md](eval-stats.md)) |
| `random_entry_entry_cost_bound` | The same, for the cost-bound entry, with the same seeds (the list is not repeated) |
| `buy_and_hold` | `hold_coin` and `perpetual_long`, each with USD and coin figures. Only for a run with R trades |
| `strategy_beside` | `fixed_fraction` and `actual_account`. Only for a run with R trades |
| `risk_based` | Only for a run with no R trades (`random_entry`, `random_entry_entry_cost_bound` are then `null`): `definition`, `settlement_currency`, `daily_points` (`n`, `first`, `last`, `day_offset_minutes`), `funding` (`source`: `history`, `constant_rate` or `none`; `constant_rate_8h`, `file_sha256`, `rows_used`, `first`, `end`, `gaps`, `largest_gap_hours`), `holds` (`hold_coin`, `constant_long_1x`, `constant_long_matched`: definition, leverage, `notional_usd`, `entry_price`, `fees_coin`, `funding_coin`, or `not_shown`), and `views.settlement` and `views.usd`, each `{currency, rows}` with one `seriesMetrics` object per row (`strategy`, `constant_long_1x`, `constant_long_matched`, plus `hold_coin` in USD only; a `null` row is one that is not shown) |
| `warnings` | Everything a reader should see first: why random entry does not apply, the metrics' small-sample warnings, moved stops, trades with no R, trades open at the end, legacy sizing, funding not modelled, funding history not used by the baselines (R path), gaps in the funding history (hold-only path) |

## Limits

- **The hash check is an integrity check, not authentication.** The hashes sit in the same `manifest.json` that anyone
  who can edit the folder can edit. It catches accidental edits, not a forged run folder.
- **Two files are written one after the other** (`baselines.json`, then `report.md`). After a crash, run the command again.
- **A re-run overwrites.** It replaces `baselines.json` and only the part of `report.md` between the baselines markers,
  with no backup. Everything is derived from the run folder, so a re-run is safe; to keep an earlier `baselines.json`
  (another seed, say), copy it aside first. The run folder's own files are never changed.
- **No upper bound on `--seeds`.** A very large value runs for a long time and holds every seed's figures in memory.
- **Inverse contracts, CME futures roots and pessimistic same-bar fills only.** A linear contract of another kind (task
  V01b) or `sameBarMode: ohlc_path` is refused.
- **Funding on the random-entry path is a constant rate.** The random trades and `buy_and_hold` apply `fundingRate8h`
  only, not a history file; with the default it is 0 and the report says funding was not modelled. A run with
  `fundingHistory` and R trades gets a warning that its baselines do not use the history. The hold-only path does use the
  history (above). Making the random-entry scan read the history is not done here.
- **The holds are on daily points.** Their drawdown is of the daily equity, so an intraday fall that recovers within a day
  is not seen, for the strategy and the holds alike. The R path's buy-and-hold rows use 1-minute closes instead.
- **Every hold is long.** The constant longs and holding the coin are the yardstick for a rule that can be long. A
  short or hedged rule (the funding-carry benchmark holds a short against its BTC collateral) is not a long, so the
  holds are context for it, not its opposite number, and its USD figures are best read beside holding the coin.
- **No random-entry baseline for a strategy without R.** A trend rule is compared with holding, not with random entries.
  A random-entry null for a stopless strategy (random entry and exit times with the same holding periods) is not built.
- **The risk fraction is not in the manifest.** The default is the engine's `riskPct` at the commit running the command;
  pass `--risk-fraction` when the run used another value (it also sizes a futures run's random draws, so the zero-contract counts follow it).
- **No margin, no liquidation; sizing only for futures.** The random trades of an inverse run are per unit of size. A
  futures run sizes each draw to whole contracts on the fixed deposit (see "Whole contracts"). Like the broker, nothing
  is rejected for margin, and no account is liquidated.
- **Time.** Measured once by hand on 2026-12-03, not reproduced by CI: 1,000 seeds of 300 trades each, on 525,600
  synthetic 1-minute bars (one year), one entry model, took 14 seconds under Node on the build machine. The command runs
  two entry models. Time grows with the trades per seed and with how long each stays open.
- **One master seed.** The result is deterministic for a seed; a different master seed gives a slightly different
  distribution. For a borderline `passes_p95`, run another seed or more seeds before reading it as a pass or a fail.
