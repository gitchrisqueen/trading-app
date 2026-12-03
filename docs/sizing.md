# Sizing on the winning signal: volatility target and capped fractional Kelly (variant V09)

Issue #104, section 8 of the [strategy alignment plan](plans/strategy-alignment-plan.md): "sizing (V09, applied only
to the winner)". Code: `src/engine/risksizing.js` (pure rules), `TradingLogic.getRiskSizingFraction` and
`recordSizingTrade` (the engine wiring), `TradeManager.recordTradeResult` (hands each closed trade over). Tests:
`__tests__/engine.risksizing.v09.unit.test.js`, `__tests__/engine.risksizing.lookahead.unit.test.js`.

**What this is and is not.** On the leaderboard at the time of writing no entry is promoted
([eval/leaderboard/leaderboard.md](../eval/leaderboard/leaderboard.md): "Promoted: 0 of 29 entries"). The plan applies
sizing only to a winning signal, and there is none. So this task builds the mechanism, off by default, and runs one
pre-registered pair of trials as a smoke test that the mechanism works inside a real backtest. **That pair is not
evidence for any edge, of the zone strategy or of the sizing.** Sizing cannot turn a signal with negative expectancy
into one with positive expectancy; at best it changes how the same signal's results compound. V09 is meant to be
applied to whichever entry is promoted later, with its own pre-registered runs.

The bot is not deployed. No live order path is added: the engine refuses `riskSizing` outside a backtest.

## The rule

Without the `riskSizing` key nothing changes: each trade risks `riskPct` of equity (1%, capped at the engine's hard cap
`MAX_RISK_PCT` of 2%), as before ([architecture.md](architecture.md), "Sizing (T18)"). With the key, the share each
trade risks at its stop is

```
base     = Kelly risk (when the Kelly part is on and warmed up), else riskPct
scale    = longVol / shortVol, at most maxScale (when the vol part is on and warmed up), else 1
riskPct' = min(base x scale, 0.02)
```

and `riskPct'` replaces `riskPct` in the usual stop-based sizing (`sizing.positionSize`): the size still comes from the
stop distance, still rounds down, still has the leverage cap, and a size below the minimum is still a skipped trade.

### Volatility target (`volTarget`)

- `shortVol` and `longVol` are the sample standard deviations of the close-to-close log returns of the last
  `shortBars` and `longBars` **closed** bars of the engine's higher timeframe (HTF: 1D on the daily preset, so bars are
  days there). The bar still forming is left out (`TradingLogic.getClosedBars`).
- The target is the instrument's own longer-run volatility, so the scale is above 1 when the recent market is calmer
  than the longer run and below 1 when it is rougher. The aim is a scale near 1 on average, so that the average risk
  stays near `riskPct`. That is not guaranteed: when volatility varies, the mean of a ratio of volatilities is above 1
  (Jensen's inequality), and the cap at `maxScale` cuts the top. The smoke test below measured the scale only on the
  trades before the Kelly warm-up. Both volatilities come from the same bars, so no annualisation is needed.
- Why a relative target and not a fixed one (for example 20% a year, as the time-series momentum benchmark uses):
  the go/no-go floors are set at 1% risk per trade ("max drawdown at most 20% at 1% risk", plan section 8). A fixed
  target below BTC's usual volatility would mostly cut the average risk, and a lower drawdown would then come from
  less risk, not from better timing. The relative target keeps the comparison at about the same average risk.
- Source of the idea: Moreira and Muir scale a portfolio's exposure by the inverse of its recent realised variance,
  "decreasing risk exposure when variance was recently high, and vice versa", with a constant c that sets the
  average exposure (read in the NBER working paper w22208, sections 1 and 2.2). Their c is chosen over the whole
  sample so the managed portfolio has the same standard deviation as buy-and-hold; that uses the whole sample, so it
  cannot be done in a backtest that must not see the future. Here the role of c is played by the trailing `longVol`,
  which uses past bars only. This scales by volatility, not variance (a milder scaling), and the windows are not
  theirs (they use the previous month of daily returns).

### Capped fractional Kelly (`kelly`)

- The input is the R multiple of each **closed** trade whose entry filled: the change in account equity (realised
  plus unrealised, fees and funding included) from the moment its stop and target were armed to the moment the
  bracket was released, over the equity at the start, over the share of equity the trade risked at its stop as the
  sizing recorded it at entry. Trades still open are not in it. R is the same whatever size the trade had, so the
  estimate does not depend on the earlier sizing.
- From the last `lookbackTrades` such trades: `p` and `q` are the shares of winners and losers, `W` the mean R of the
  winners and `L` the mean |R| of the losers (a trade at exactly 0R counts in the total only). The full Kelly share of
  equity to lose at the stop for this two-outcome model is the `f` that maximises `p log(1 + f W) + q log(1 - f L)`:

  ```
  f* = (p W - q L) / (W L (p + q))      which is p / L - q / W when no trade is at 0R
  ```

  Losses are measured, not assumed to be exactly 1R, so fees and slippage past the stop are in `L`.
- Kelly risk = `fraction x f*`, kept between `minRiskPct` and `maxRiskPct`. No loser in the window gives the cap, no
  winner (or a negative `f*`) the floor.
- **Why a floor and not zero.** Kelly says not to bet when `f*` is 0 or less. Sizing to zero would stop trading for
  good: no new trade closes, so the estimate never changes again. The floor keeps a small bet so the estimate can
  recover. A run that should stop trading when the estimate turns negative needs a separate rule, not this one.
- **Estimation error.** The Kelly fraction depends on the estimated win rate and payoff, and with tens of trades
  these are very uncertain: with 50 trades and a win rate near 30%, the standard error of the win rate alone is about
  0.065. Hsieh, Barmish and Gubner show that a Kelly fraction computed from an empirical sample can differ greatly from
  the one the true distribution gives (arXiv 1710.01786, section III, read). Betting a fraction of Kelly and capping
  it limits the damage of an estimate that is too high; it does not remove the error. This is the main reason V09
  should only be applied to a signal that has already passed the leaderboard on its own.

### Warm-up

- **Vol part:** until `longBars + 1` closed HTF bars exist, the scale is 1. The daily preset loads 93 days of HTF
  history before the first replayed bar ([architecture.md](architecture.md), market presets), so with
  `longBars` 90 the vol part is ready from the first bar of the replay.
- **Kelly part:** until `minTrades` trades have closed in the run, the base is `riskPct`. A run starts with no trades
  (nothing is carried over from other runs), so the first `minTrades` trades are sized at `riskPct` times the vol
  scale.

### Limits that do not move

- Never above `MAX_RISK_PCT` (2%): `riskPct'` is capped, `kelly.maxRiskPct` must be at most 2%, and
  `sizing.positionSize` caps again.
- The risk limits (task T24, [risk-limits.md](risk-limits.md)) are untouched and always on. The open-risk limit sees
  each trade's real loss at its stop as a share of equity. An open trade with no recorded risk (only after a
  restart) counts as 2%, the most a V09 trade can risk, instead of `riskPct`.
- `riskSizing` needs `sizingMode: "spec"` and a backtest: the engine and the run config refuse it otherwise.

## Settings and the default-off rule

`riskSizing` is not in `DEFAULT_PARAMS`. A run config without it normalises, hashes and replays exactly as before:
the same normalised config and `config_hash`, the same parameters and `param_hash`, the same ledger, requests and
decisions (the pinned tests pass unchanged; `__tests__/engine.risksizing.v09.unit.test.js` checks the two hashes of a
default zones config against values recorded on master at 1b597fe before this change). With the key, every setting is
written out in the normalised config, the engine parameters and the trial record's `params`, so the hashes change.

```json
"riskSizing": {
  "volTarget": {"shortBars": 30, "longBars": 90, "maxScale": 2},
  "kelly": {"fraction": 0.5, "lookbackTrades": 50, "minTrades": 30, "minRiskPct": 0.0025, "maxRiskPct": 0.02}
}
```

A part that is missing or `null` is off; an empty object `{}` takes the defaults below. At least one part must be on
(leave the key out for fixed-fraction sizing). Unknown keys are refused. Zones strategy only.

## Pre-registered parameters

Fixed on 2026-12-03, before any real-data run with this code. Nothing here changes after a result is seen.

| Setting | Value | Source |
|---|---|---|
| `volTarget.shortBars` | 30 (days on the daily preset) | Research default. About one month, the window Moreira and Muir use for realised variance (the previous month of daily returns); not tuned |
| `volTarget.longBars` | 90 | Research default, no source: the longest window the daily preset's 93 days of HTF history fills before the first replayed bar, so there is no in-run warm-up |
| `volTarget.maxScale` | 2 | Set so that at `riskPct` 1% the vol part alone can reach the 2% hard cap and no further. No source |
| `kelly.fraction` | 0.5 (half Kelly) | Research default. Fractional Kelly is the standard response to over-betting and estimation error (Hsieh, Barmish and Gubner describe it as a "reduction of the optimal Kelly fraction so that less capital is at risk on each bet", read). The value 0.5 is a convention; no source read here fixes it |
| `kelly.lookbackTrades` | 50 | Research default, no source. Long enough that one trade moves the win rate by 2 points; short enough to follow a change |
| `kelly.minTrades` | 30 | Research default, no source. The warm-up: below it the estimate is too rough to use at all |
| `kelly.minRiskPct` | 0.0025 (a quarter of `riskPct`) | Research default, no source. The floor that keeps the estimate updating (see "Why a floor and not zero") |
| `kelly.maxRiskPct` | 0.02 | The engine's hard cap `MAX_RISK_PCT` (spec section 13) |

## Pre-registered runs (smoke test of the mechanism)

Fixed on 2026-12-03, before any real-data run with this code.

- **Instrument and data:** BTC-PERPETUAL, the fetched 1-minute bars (`data/deribit/BTC-PERPETUAL/1/manifest.json`)
  and funding (`data/deribit/BTC-PERPETUAL/funding.csv`).
- **Range:** 2024-12-01 to 2025-12-01, the one-year range of the merged breadth run (PR #157) and of the other lane
  variants, ending at the holdout boundary. Nothing from 2025-12-01 on is read. The full research range is not run:
  the first full-range zone runs were stopped by a 2-hour tool limit after replaying about 2 of 3.4 million bars, and
  a full run was projected at about 5 hours (issue #134). The range was chosen on run time alone, before any result of
  these configurations existed.
- **Preset and costs:** the daily preset (HTF 1D, ITF 60, LTF 15), default broker costs (no `broker` key), funding
  from the fetched history, 1 BTC starting equity. Risk limits at their defaults (always on).
- **Exactly two configurations**, one trial each, run on the same commit of this branch (after master 24e1f15,
  issue #193):

| Run id | Family | Extra keys |
|---|---|---|
| `v09-1y-baseline` | `zone-baseline` | none (fixed 1% risk) |
| `v09-1y-sizing` | `v09-sizing` | `"riskSizing": {"volTarget": {}, "kelly": {}}` (every default above) |

The common config:

```json
{
  "family": "zone-baseline",
  "purpose": "V09 smoke test: paired baseline, every rule switch at its spec value, fixed 1% risk",
  "instrument": "BTC-PERPETUAL",
  "data": {"manifest": "data/deribit/BTC-PERPETUAL/1/manifest.json"},
  "fundingHistory": "data/deribit/BTC-PERPETUAL/funding.csv",
  "from": "2024-12-01",
  "to": "2025-12-01",
  "timeframes": "daily",
  "startingEquityBTC": 1
}
```

Each config is saved to a file outside the repository and run with the trial ledger (the data under `data/deribit/`
comes from the repo's fetcher, [data.md](data.md)):

```bash
npm run backtest -- --config v09-1y-baseline.json --run-id v09-1y-baseline
npm run backtest -- --config v09-1y-sizing.json --run-id v09-1y-sizing
```

**What is reported**, for both runs: the halt (which limit, the date, equity) and every pause, from the run's
`RISK LIMIT` log lines; the first and last entry dates; the trade count; expectancy in R with its weekly
block-bootstrap interval; mean R before costs and fees in R; entries filled as taker (issue #179); and, for the sizing
run, how the risk share moved (the smallest, largest and mean share used, how many trades were sized after the Kelly
warm-up). Equity at the end or at the halt is reported for both.

**How to read it.** The two runs take the same signals until their equity paths differ. R per trade does not depend
on size, so where both runs take the same trades their R is the same; the sizing changes the equity path, and through
it which daily-loss pauses and drawdown halts fire and when, and so which later trades are taken at all. "The sizing
run halted later" and "the sizing run was better per trade" are different claims. With one year, one market regime
and a few dozen trades before a halt, the pair can show that the mechanism runs and changes the risk share as
designed; it cannot show that the sizing improves anything.

## Results of the smoke test (one year, 2024-12-01 to 2025-12-01)

Run on 2026-12-03 at commit e3cad04 of this branch (master f8260d0 merged in, which holds 24e1f15, issue #193, and
426a942, issue #179), one trial each in `eval/trials/v09-volatility-kelly-sizing.jsonl`, both finished. Reports from
the run command (seed 1, 10,000 bootstrap draws); risk events from each run's log. Measured on one machine, not
reproduced by CI. No other run of these configurations was made, and none failed.

**Both runs were halted by the drawdown limit.** The engine's risk limits (task T24) run inside every backtest and
cannot be switched off. Under the go/no-go rules a halt in a test window fails a candidate
([go-no-go/preregistration.md](go-no-go/preregistration.md), section 1).

| | Baseline (fixed 1%) | Sizing on (V09 defaults) |
|---|---|---|
| Trial | `tr_ad1614900edd1501` | `tr_6cbf36bd523f2318` |
| Family | `zone-baseline` | `v09-sizing` |
| Ledger sha256 | `6d7f48c4…` | `d352913a…` |
| Halt | drawdown 15.33% (limit 15%), equity 1.0204 BTC against a high-water mark of 1.2052, with the last trade's stop exit, 2025-03-22 13:28 UTC | drawdown 15.02%, equity 1.0090 BTC against 1.1873, with the last trade's stop exit, 2025-04-28 23:07 UTC |
| Pauses before the halt | 5 loss-streak (5 losses in a row, 24 h), no daily-loss pause | 9 loss-streak, no daily-loss pause |
| First and last entry | 2024-12-20 17:56 to 2025-03-22 11:52 UTC | 2024-12-20 17:56 to 2025-04-28 19:03 UTC |
| Trades (wins) | 67 (18) | 121 (29) |
| Weekly blocks | 10 | 16 |
| Exits by reason | stop 47, target 18, breakeven_stop 2 | stop 84, target 29, breakeven_stop 8 |
| Expectancy, net, R | -0.117 | -0.216 |
| 95% block-bootstrap interval | -0.434 to 0.295 (too few weeks to rely on) | -0.463 to 0.044 (too few weeks to rely on) |
| Mean R before fees and funding | +0.109 | +0.026 |
| Fees, mean R per trade | 0.226 | 0.242 |
| Entries filled as taker | 0 of 67 | 0 of 121 |
| Equity at the end (BTC, the run holds nothing after the halt) | 1.0204 | 1.0090 |
| Largest drawdown on daily points | 12.85% | 11.03% |
| Smallest edge the count can tell from zero | 0.649 R | 0.458 R |

The halts are measured on equity at every event; the report's drawdown is on one point a day, so it is smaller.

**Why a negative mean R ends with more equity than it started.** The money a trade makes is its R times the coin it
risked, and the coin risked varies from trade to trade (equity, the stop and the leverage cap all change it). Summed
over the trade logs, R times the risk in coin gives +0.0204 BTC for the baseline and +0.0090 BTC for the sizing run,
equal to each run's sum of net P&L and to its equity change. In both runs the winners happened to carry more coin at
risk than the losers (baseline: 0.0081 against 0.0072 BTC on average), so a total of -7.82 R still left +2.04%.

**The two runs took the same first 67 trades.** The sizing run's first 67 trades have the same zone, entry time and R
as the baseline's 67, so on those trades the mean R is -0.117 in both: sizing does not change R per trade. The
loss-streak pauses count trades, not money, so they fired at the same times. What differed is the money at risk.
The baseline halted on its 67th trade. The sizing run, risking less once the Kelly estimate had warmed up, was 15.02%
below its high-water mark only on its 121st trade; its 54 extra trades, 2025-03-22 to 2025-04-28, averaged -0.34 R.
**The sizing run halted later because it risked less, not because it traded better.** It ended with less equity
(1.0090 against 1.0204 BTC).

**How the risk share moved** (risk in coin at the stop, costs excluded, over equity before the entry; read from the
trade logs and ledgers, so a little below the configured share, which includes costs):

- Baseline: mean 0.70% of equity, from 0.12% to 0.97%. The 3x leverage cap (`maxLeverage`) bound about 42 of the 67
  entries (notional at least 2.9 times equity at entry), so the baseline seldom reached its 1% risk.
- Sizing run, trades 1 to 30 (Kelly warm-up, vol scale only): the size relative to the same trade in the baseline was
  from 0.97 to 1.17, median 1.00. The vol scale stayed near 1, and where it was above 1 the leverage cap often held the
  size where it was (24 of these 30 entries were at the cap).
- Sizing run, trades 31 to 121 (Kelly warmed up): mean 0.37%, from 0.09% to 1.66%. Reconstructed from the trade log's
  R (an approximation of the R the engine recorded, see Limits), the half-Kelly risk was at the floor (0.25%) for 71 of
  these 91 trades, at the 2% cap for 14 and between for 6. The first 30 trades averaged -0.055 R, so trade 31
  (2025-01-24) was sized at the floor. Four of the next six trades were winners near 3R, and the estimate rose to the
  cap for trade 35 and for trades 37 to 49 (2025-03-02 to 2025-03-09). From trade 52 (2025-03-11) to the halt it sat
  at the floor.

**What this shows.** The mechanism runs inside a real backtest, is causal by test, leaves the R of the trades it shares
with the baseline unchanged, moves the risk share between the floor and the cap as designed, and stays inside the
risk limits. Its effect in this year was to shrink the bets of a signal that was losing, which delayed the drawdown
halt by five weeks and added 54 trades that averaged -0.34 R. It is a smoke test, **not evidence for any edge**: one
instrument, one year, one regime, a signal with no promoted entry, and a Kelly estimate from 30 to 50 trades. It also
shows two things to carry into a later V09 run on a promoted signal: the 3x leverage cap, not the risk share, sets the
size of most tight-stop zone trades, so upward scaling often does nothing; and a Kelly estimate from 30 to 50 trades
can jump to the 2% cap after a handful of wins (here, just before a run of losses).

**Not comparable with earlier one-year baselines.** The V08a baseline ([exit-engineering.md](exit-engineering.md))
was run at 6e24b49, before 24e1f15 (issue #193) and 426a942 (issue #179) changed the engine; it halted on 2025-01-21
after 35 trades, and 24 of its 35 entries filled as taker. With #179 merged no entry here filled as taker. The two
baselines must not be read as one series.

## Limits

- One instrument, one preset, one year, one pair: see above. The baseline lost money in every earlier one-year run
  ([exit-engineering.md](exit-engineering.md), "Results"), so the Kelly estimate, once warmed up, is expected to sit at
  the floor for most of the run. That tests the floor, not the cap.
- The R that feeds the Kelly estimate is measured on the risk limits' equity (realised plus unrealised) from the
  arming of the legs, against the share of the realised balance risked at sizing time. With one position at a time
  the two balances differ only by the entry fee and the open trade's own P&L at arming; the figure is an
  approximation of the trade log's R, not the same number.
- The two-outcome Kelly model treats every winner as the mean winner and every loser as the mean loser. Partial
  outcomes (breakeven stops, trailed stops) are folded into those means.
- Stop-based sizing already adapts to volatility in part: a wider stop gives a smaller position. The vol scale acts
  on top of that, so the two partly overlap, and the volatility of daily returns is not the volatility that sets a
  15-minute stop. The 90-bar window also contains the 30-bar one, so the two estimates are not independent.
- Issue #179: many zone entries fill as taker with tight stops, so fees are a large share of R. The sizing does not
  change that; it scales the fee in money with the size.
