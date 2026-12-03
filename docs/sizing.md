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
  than the longer run and below 1 when it is rougher. Over time the scale averages near 1, so the average risk stays
  near `riskPct`. Both volatilities come from the same bars, so no annualisation is needed.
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
- Issue #179: many zone entries fill as taker with tight stops, so fees are a large share of R. The sizing does not
  change that; it scales the fee in money with the size.
