# Trade log and metrics

`npm run backtest:report -- <run folder>` turns a finished backtest run (`docs/backtest.md`) into a trade log and a
fixed set of metrics, computed the same way for every run. Variants can then be compared, and later tasks (baselines,
the profit eval, walk-forward, the leaderboard) build on these files. The random-entry and buy-and-hold baselines
are in [backtest-baselines.md](backtest-baselines.md).

Backtest only: nothing here places an order or talks to an exchange. The trading rules and the simulated broker are
unchanged by this task.

```bash
npm run backtest -- --config my-config.json --run-id try-1
npm run backtest:report -- runs/try-1                 # seed 1, 10,000 bootstrap draws
npm run backtest:report -- runs/try-1 --seed 7 --reps 20000
```

| File written into the run folder | Contents |
|---|---|
| `tradelog.csv` | One row per trade (columns below). Empty cell = `null` |
| `metrics.json` | Every metric with its sample size, the exclusions, the warnings, the never-filled brackets, the ledger anomalies and the caveats |
| `report.md` | The same in a short readable report: config hash, data range, cost settings, funding yes or no, every caveat |

Every backtest CSV (`tradelog.csv`, the walk-forward `trades.csv` and `equity.csv`, the portfolio `weeks.csv`, the
trial table) goes through one cell writer, `src/backtest/csvcell.js`. A text cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return
gets a leading `'`, so a spreadsheet shows it and does not run it as a formula; a program that reads the file back
strips that one `'`. A number is never changed (a negative R stays a number). The trade log's own text cells (ids,
exit reasons) never start with one of those characters, so no result file changes.

The report is built only from the run folder. It refuses a ledger, order record or decision record whose sha256
differs from `manifest.json`, so a report is never made from edited run files. A run from before the order and
decision hashes were recorded is read with a caveat that says so. The manifest itself is trusted: anyone who can edit
the folder can edit it too. The three output files are written one after another and overwrite the earlier ones; after
a crash, run the command again. It re-reads the 1-minute bars (through the holdout guard, purpose
`research`) for the excursions and for marking a trade still open at the end. Running it twice with the same seed gives
byte-identical files.

## The reporting rule

**No figure appears without the sample size it rests on.** In `metrics.json` every metric has an `n`. In `report.md`
every row has an `n` column, and every yearly row an `n`. A figure that is not defined (no losing trade, fewer than
two trades, no trades at all) is `null` with a `reason`, never 0 and never Infinity.

**No trade is dropped silently.** A trade with no R multiple stays in `tradelog.csv` and is counted in
`metrics.json` under `exclusions` (by reason), and the report prints the count. Entries that never filled are listed
separately with a reason. Anything unusual in the ledger (funding booked while flat, a position that flipped sign) is
listed under `anomalies`, and so is an entry order still resting at the end of the run (below).

**An entry still resting at the end of the run** (`entry_open_at_end`, issue #215). Each entry order in
`requests.json` that has neither a fill in the ledger nor a `cancelByLabel` after it is also an `anomalies` entry,
in request order after the ledger anomalies. It holds `uid`, `order_type`, `amount`, `price`, `placed_time` (and
`time`, the same in ms), `rested_minutes` (from placement to the end), `rest_ends` and `rest_basis`. The end is the end
of the replay (the last replayed close) when the 1-minute bars could be read again (`rest_basis` "end of the
replay"); otherwise it is the last time in the ledger or the requests ("last recorded event"), which can understate
the rest. `report.md` lists it under "Ledger anomalies" with its order type, price, rest time (to a tenth of a minute) and
`rest_basis`. This is the same
set as the `unfilled_brackets` rows that were not cancelled, with a rest time added; trades, R and equity do not
change. A run since issue #299 also records each refused `placeOrder` in `rejections.json`. An unfilled entry with a rejection
(same label, same simulated time, each rejection used once) is an `entry_rejected` anomaly instead, with `uid`,
`order_type`, `amount`, `price`, `placed_time`, `rejected_time` and the broker's `reason`; its `unfilled` row says
"rejected by the broker". It is listed also when the engine cancelled the entry afterwards. The rest are still
`entry_open_at_end`, and their `note` says no rejection was recorded. A run with no `rejections.json` (older runs)
cannot tell the two apart, and its `note` says so. Trades, R and equity do not change. Live, `Deribit.getRejections()`
returns the same fields (wall-clock `time`, last 1000).

**Small samples are called small.** Fewer than 30 trades: "very small sample". Fewer than 100: below the go/no-go
floor. Fewer than 30 weekly blocks: the bootstrap interval is probably too narrow. A measured expectancy no larger than
the smallest edge the sample can tell from zero is stated as such. These are in `warnings` and in the report under
"Read this first".

## What a trade is

A trade is one round trip of the position, flat to flat, found from the ledger's own `position` column. It is tied to
its bracket through the label of its first entry fill (`<uid>|entry`, `docs/architecture.md`) and the matching
`placeOrder` in `requests.json`. The same uid can be placed more than once in a run (for example when an unfilled
entry is cancelled and the same zone is queued again); each fill is matched to the placement it came after.

- A scale-in (a second entry fill before the position is flat) is part of the same trade. The entry price is the
  average (harmonic for an inverse contract, as the broker does; arithmetic for a linear one).
- A partial exit (a target leg shrunk with the position) is part of the same trade; the exit price is the average of
  the exit fills and the exit time is the last one.
- A fill that flips the position closes one trade and opens the next. The fee is split by the share of the fill that
  closes. The closed trade's exit reason is `other` and the flip is listed as an anomaly.
- An entry fill that only reduces the open position (a `<uid>|entry` fill against it, no flip) is an exit of that trade,
  but it still counts as the fill of its own entry request: that entry is not listed as never filled and is not an
  `entry_open_at_end` anomaly (issue #300). Which trade it belongs to, and every trade figure, is unchanged.
- An entry fill against an open opposite position (a `<uid>|entry` fill that reduces, closes or flips it: on a
  perpetual the broker nets) is still an exit of that trade, with exit reason `other` when it is the last one, and is
  also listed under `anomalies` as `netted_entry` (issue #307): `uid` (the entry that filled), `open_uid` (the trade
  it netted against), `time`, `amount` (the open amount it took, in the order-size unit: USD contracts for an
  inverse contract, base units for a linear one) and `outcome` (`reduced`, `closed` or `flipped`). A flip also gets
  `position_flipped`. Trades, R and equity are unchanged.
- Funding rows booked while a trade is open belong to it.
- A trade still open when the replay ends is kept, marked at the last replayed close with a pretend taker exit fee,
  with exit reason `end_of_run`. It is counted in `exclusions.open_at_end_of_run` and in a warning. Without the bars
  to mark it, it has no exit and no R and is excluded.

### Decision-time facts

The engine reports each bracket as it adds it to its queue (`options.onDecision` of `TradingLogic`, filled by the run
loop into `decisions.json`): the zone type (`demand` or `supply`), the timeframe role and value, the odds-enhancer
breakdown and score, the curve and trend keys, and the reward-to-risk the engine computed. The callback only reads. The
queue, the orders and every decision after it are the same with or without it (a test compares the ledger hash and the
order record of a run both ways). The same uid can be reported again once its bracket has left the queue (placed, or dropped);
the trade log uses the latest report at or before the entry order. A run made before this record existed has no
`decisions.json`: the columns are empty and the report says so.

## Trade log columns

| Column | Meaning |
|---|---|
| `trade_id`, `uid`, `instrument`, `side` | Order of entry; the bracket uid; `long` or `short` |
| `decision_recorded`, `decision_time`, `zone`, `timeframe_role`, `timeframe`, `curve`, `trend` | From the decision record. Empty when not recorded |
| `oe_freshness`, `oe_strength`, `oe_time`, `oe_profit_zone`, `oe_score` | The odds-enhancer breakdown and its total, as the engine scored the bracket |
| `planned_entry`, `planned_stop`, `planned_target` | From the uid |
| `risk_price`, `risk_ccy` | Planned risk in price, and in the settlement currency (below) |
| `settlement_currency` | `BTC` for an inverse BTC contract, `USDC` for a linear USDC contract |
| `entry_time`, `entry_price`, `entry_amount` | The first entry fill's bar open time; average entry price; total amount entered |
| `exit_time`, `exit_price`, `exit_reason`, `open_at_end` | Last exit fill (or the end-of-run mark) |
| `fees_ccy`, `funding_ccy`, `gross_pnl_ccy`, `net_pnl_ccy`, `net_pnl_usd` | Settlement currency, except the USD column |
| `r_multiple`, `r_null_reason`, `fees_r`, `funding_r` | R and its parts; the reason when R is empty |
| `holding_minutes`, `bars_in_position` | Exit minus entry; the same plus the bar the exit happened in |
| `mae_r`, `mfe_r`, `excursion_reason` | Worst and best excursion in R; the reason when empty |
| `zf_fvg_present`, `zf_fvg_size_ratio`, `zf_order_block`, `zf_sweep`, `zf_legout_volume_ratio`, `zf_base_volume_ratio`, `zf_nested` | Zone features of the entry zone (V10, [zone-features.md](zone-features.md)). Empty for a run without them and for a decision with none |

Times are 1-minute bar open times: a fill is dated to the bar it happened in.

**Exit reasons.** `target` (the `|target` leg filled), `stop` (the `|stop` leg, never moved), `breakeven_stop` (the
engine moved the stop with `editStopOrder`, the last move put it exactly at the planned entry price, then it filled),
`trail_stop` (moved to any other price, then filled), `market_flatten` (the engine's `closeOpenPosition`, label
`close_position`), `time_stop` (the V08a time stop's reduce_only market close, label `<uid>|tstop`;
[exit-engineering.md](exit-engineering.md)), `partial_target` (the V08b partial leg, label `<uid>|ptgt`, when it is
the trade's last exit fill; a trade that took the partial and left on another leg is named by that leg), `end_of_run`,
`other` (an exit label this log does not know, or a flip). A stop edit that left the stop at its planned price (it
only cut the size, after a partial exit) is not a move: that stop's exit reads `stop`. A trade with several exit fills
is one row; its R, fees and excursions are computed as in [exit-engineering.md](exit-engineering.md), "The trade log
with two exits".

### R multiple

```
net P&L      = realised P&L - fees + funding            over the whole trade, in the settlement currency
planned risk = entry amount x distance from the PLANNED entry to the PLANNED stop, in the settlement currency
                 inverse contract: amount * |1/entry - 1/stop|      linear contract: amount * |entry - stop|
R            = net P&L / planned risk
```

- The risk is the engine's plan, not what happened. Slippage, a gap, fees and funding are measured in the numerator
  against that fixed risk: adverse ones lower R (a stop that fills at a gap can lose more than 1 R), favourable ones (a
  gap through the target, a better fill) can raise it.
- The amount is the amount actually entered, so a position the engine sized differently is still measured against its
  own planned risk.
- A zero, missing, unreadable or non-finite planned risk gives `r_multiple: null` and an `r_null_reason`, never 0.
- For an inverse contract P&L is in BTC and is not linear in price. A target 6 price units above a 1-unit stop is
  about 5.6 R after the conversion, not 6 R (see the hand-computed scenario in `__tests__/backtest.report.unit.test.js`).
  This is how the account actually moves.

`fees_r` and `funding_r` are fees and funding divided by the same planned risk. `net_pnl_usd` converts the settlement
currency at the exit price for an inverse contract and at 1 for a USD-stable quote; it is for reading, not used in any
metric. The exchange index price is not used.

### Excursions

`mae_r` and `mfe_r` are price distances divided by the planned risk in price ("price-R"), signed so MAE is at most 0
and MFE at least 0. For an inverse contract a price-R is not the `r_multiple` (the P&L in BTC is not linear in price),
so do not compare the two. The 1-minute bars cannot say what came first inside a bar, so both are bounded the safe way
in price terms:

- MAE uses the lowest low (long) or highest high (short) over the bars from the entry bar to the exit bar, both
  inclusive. The extreme may have come before the entry fill or after the exit inside those bars, so MAE is
  overstated in price, never understated.
- MFE uses only the bars strictly between the entry bar and the exit bar, plus the exit price itself. MFE is
  understated in price, never overstated.

## Metrics

All R metrics use the trades that have an R multiple, ordered by exit time. `n` is that count unless stated.

| Metric | Definition | What it can hide |
|---|---|---|
| Trade count | Trades with an R multiple, with the number excluded and why | Excluded trades are usually the odd ones; read the count |
| Win rate | Trades with R > 0 divided by `n`. A breakeven trade (R = 0 exactly) is not a win. 95% Wilson interval | Says nothing about size: 30% winners at 4 R beat 70% at 0.3 R |
| Expectancy (mean R) | Sum of R divided by `n`. Also total R, the sample standard deviation and the standard error `sd / sqrt(n)` (null for `n` < 2) | One trade of 20 R in 50 moves it by 0.4 R. Read it with the median and the best-5% share |
| 95% bootstrap interval of mean R | Block bootstrap by calendar week of exit (UTC, Monday to Sunday). The weeks that have a trade are the blocks; each draw picks as many whole weeks as there are, with replacement, and takes total R over total trades of the drawn weeks. 10,000 draws, fixed seed (default 1), 2.5th and 97.5th percentiles | Weeks are the unit, not trades: with few weeks the interval is too narrow. Null with fewer than 2 weeks. Autocorrelation longer than a week is not captured |
| Median R | Middle R; the mean of the two middle values for an even `n` | A median near 0 with a high mean means the result sits in a few trades |
| Profit factor | Gross profit in R divided by gross loss in R (R > 0 against R < 0). Null when there is no losing trade | Unstable with few losses; one large win dominates |
| Average win, average loss | Mean R of the winners and of the losers, each with its own `n` | Null when there are none |
| Max drawdown in R | Largest fall of cumulative R from its running peak, starting from 0 R, over closed trades in exit order | Closed trades only: an open loss is not in it |
| Max drawdown in percent of equity | Equity multiplied by `(1 + f x R)` per trade at a stated fixed risk fraction `f` (0.5% and 1% are reported), largest fall from the running peak. A trade that loses more than `1/f` ruins the account: equity 0, drawdown 100% and `ruined: true` | Assumes the engine's real sizing equals a fixed fraction; it does not (it multiplies risk by the odds-enhancer score). It is a comparison across variants, not a forecast of the engine's own account |
| Longest losing streak | Most consecutive trades in exit order with R <= 0 | A breakeven counts as part of a streak (it did not win) |
| Exposure | Share of the replay window in a position: the union of every trade's bars (entry bar to exit bar inclusive), clipped to the window | Time in a position is not capital at risk |
| Trades per month | Trades in the log divided by the window length in months (365.25 / 12 days). Null when the window is shorter than a month | Counts every trade in the log, excluded ones too |
| Results by calendar year | Per UTC year of exit: `n`, total R, mean R, win rate, and a small-sample flag (n < 30). Years with no trade in the window show `n` 0 | Few trades per year; a year of 4 trades is noise |
| Share of total R from the best year | Total R of the year with the most R divided by total R. Null unless total R > 0 | Can exceed 100% when other years lost |
| Share of total R from the best 5% of trades | The best `ceil(0.05 x n)` trades' R divided by total R. Null unless total R > 0 | For n up to 20 it is the single best trade |
| Fees and funding in R | Sum of `fees_r` (a cost) and of `funding_r` (received; negative is paid) | Funding is 0 when the run did not model it; the report says so |
| Smallest detectable edge | `(t(0.975, n-1) + 0.8416) x se`: the smallest true average edge this sample would reliably (80% power) tell from zero at 95%. `se` is the larger of the plain standard error `sd / sqrt(n)` and the standard error the weekly bootstrap implies (its half-width / 1.96). Also reported: `ci_half_width_95` (`t x se`), the smaller 50%-power figure: an edge that size is missed half the time. Null for `n` < 2 or zero variance | Assumes the spread seen is the true spread; a sample with few trades under-states it |

Everything is deterministic for a given seed: the bootstrap uses its own seeded generator (mulberry32) and nothing
reads a clock.

## Risk-based metrics

The R metrics need a stop: R is measured against the planned risk to the stop. A strategy with no stop, such as the
time-series momentum benchmark ([benchmark-tsmom.md](benchmark-tsmom.md)), has no R multiple and none is invented; its
trades are counted as excluded. So the report also gives, for **every** run, a set of metrics built from the account's
daily equity, which need no stop. The zone strategy and the benchmark are then compared on the same terms: the same
starting equity, the same data and costs, each at its own sizing (the zone strategy at its configured risk fraction).
The R metrics above are unchanged. They are in `metrics.json` under `risk_based` and in `report.md` under "Risk-based
metrics (no stop needed)". Code: `src/backtest/riskmetrics.js`.

**Daily equity.** Points at the replay start, at every daily boundary inside the window (Deribit's 08:00 UTC, the venue
offset of the daily bar) and at the replay end. Equity at a point is the realised equity from the ledger (deposits,
realised P&L, fees, funding) for every entry dated before the point, plus the open position's unrealised P&L at the
last 1-minute close at or before the point. Equity is in the settlement currency (BTC for BTC-PERPETUAL). The average
entry is rebuilt from the fills as the broker keeps it (harmonic for an inverse contract, arithmetic for a linear one;
a flip restarts it). A daily return is `E(k) / E(k-1) - 1`; a return after equity reached 0 or below is -100%. The
first and last returns cover part of a day when the window does not start or end on a boundary.

| Metric | Definition | n | What it can hide |
|---|---|---|---|
| Daily returns, days | Number of daily returns; window length in days; start and end equity | returns | |
| Total return | `E_end / E_start - 1` | returns | |
| Annualised return | `(E_end / E_start)^(365 / days) - 1`, compounded | returns | A short window annualises to extreme figures |
| Annualised volatility | Sample standard deviation of the daily returns x `sqrt(365)` | returns | Daily points only: a move inside a day that reverses is not seen |
| Sharpe ratio | Mean / sample standard deviation of the daily returns x `sqrt(365)`; risk-free rate 0 | returns | |
| Sharpe standard error | `sqrt((1 + SR^2 / 2 - skew x SR + (kurtosis - 3) / 4 x SR^2) / n) x sqrt(365)`, with SR the daily Sharpe and skew and kurtosis (not excess) the population moments of the daily returns. This is the non-normal, independent-returns form (Mertens 2002; Opdyke 2007) | returns | Assumes independent returns: a trend follower's returns are autocorrelated, so the true error can be larger |
| Max drawdown | Largest `1 - E / running peak` over the daily points | points | Intraday drawdowns are not seen |
| Return over max drawdown | Annualised return / max drawdown; null without a drawdown | returns | Rests on one worst episode |
| Turnover | Notional traded (inverse: `amount / price`; linear: `amount x price`, in the settlement currency) / mean daily equity, a year (x 365 / days); `total` is the same for the whole window | fills | |
| Fees, funding | Sums over the ledger, in the settlement currency and as a share of starting equity; funding received is positive | fills; funding rows | Funding is 0 when the run did not model it |
| Exposure | Share of the window with a position open, the position changing at each fill's bar time | fills | Says nothing about size |
| Average gross leverage | Mean over the daily points of position notional at the mark / equity | points with a mark | |
| Results by year | Per UTC year of each return's end: `n`, compounded return, annualised volatility, Sharpe | returns per year | A year with few returns is flagged as a small sample (n < 30) |

The bars come from the same guarded re-read the report already does. When they cannot be read, the section says so and
holds no figure.

Sources for the standard error: Mertens, E. "Comments on variance of the IID estimator in Lo (2002)", 2002; Opdyke, J.
D. "Comparing Sharpe ratios: so where are the p-values?", Journal of Asset Management 8(5), 2007.

## What these metrics cannot do

- They describe one run. They do not correct for the number of variants tried; a trial ledger, the deflated Sharpe
  ratio and the other overfitting controls are later tasks (plan section 8).
- They are in-sample unless the run's date range is out of sample. Nothing here knows which it is.
- They measure the engine as it is, defects included (`docs/testing.md`), on the simulated broker's fills
  (`docs/backtest-simbroker.md`, "Known biases"), with funding off unless the run modelled it.
- Sample size and edge, at 80% power and 95% confidence: the trades needed are `((1.96 + 0.84) x sd / edge)^2`. With
  an R standard deviation of 1.8 (the plan's working figure for a 3 R target, plan section 8) a 0.1 R edge needs about
  2,540 trades, and 100 trades resolve only an edge of about `2.8 x 1.8 / 10 = 0.5 R`. At 50% power (an edge the
  sample finds half the time) the figures are about 1,250 trades and 0.35 R; plan section 8 quotes those. The
  smallest-detectable-edge figure is there so a reader sees this for the actual count.
- A scale-in is measured against the first bracket's planned stop and entry but the total amount entered, so a
  scale-in placed at another stop has an approximate planned risk.
- `expectancy_r.ci_excludes_zero` is `null` (and `ci_reliable` false, with a reason) when there are fewer than 30
  trades or 30 weekly blocks: an interval that rough says nothing about zero. Later tasks that read `metrics.json`
  must check `ci_reliable` first.
