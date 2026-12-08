# Futures supply/demand test: pre-registration (T28b)

Issue #420, part of #418. This document fixes, before any ES, NQ or GC bar is read, what the one futures test of the
supply/demand (S/D) strategy runs, how a parameter set is chosen, what counts as passing, which result decides, and the
sentence the report prints for every outcome. When it was written no CME data was on the host that wrote it, and none
was read. Nothing here runs a backtest or changes code. Backtest only: no order is placed and nothing talks to an
exchange.

The owner chose this test on 2026-12-08 (#418, option 1): one last, bounded test of the S/D strategy with the rules of
the published OTA Core Strategy ([ota-core-alignment.md](../plans/ota-core-alignment.md), T28a) on the markets it was
taught on. **If it fails the bar of section 6, S/D work stops for good.** Every S/D result so far was on
BTC-PERPETUAL, where every zone candidate made 0 out-of-sample trades: none of the 396 training windows of the
documented strategy scored above 0 ([go/no-go results](../reports/2026-12-05-go-no-go-results.md)).

**How this document is frozen.** It is the text of the test. A separate, later PR (the **freeze PR**) adds the freeze
block of section 10, after the engine and scoring code of section 6 ("Prerequisites") has merged, exactly as the
go/no-go test was frozen in its own PR. The freeze PR adds that block and changes no other line of this document. Any
other change after the freeze invalidates the test.

Words used below. A **cell** is one instrument with one preset: ES, NQ and GC with `daily` and `hourly` make six. A
**parameter set** is one row of the grid of section 3. **OOS** is a cell's stitched test windows (section 4).
**Pooled** means all six cells together; **per instrument** means one instrument's two cells together. "Go/no-go
section N" means section N of [preregistration.md](preregistration.md).

## 1. Scope and data

| Item | Fixed value | Why |
|---|---|---|
| Instruments | ES (E-mini S&P 500), NQ (E-mini Nasdaq-100), GC (gold), CME Globex outright futures, the held contract of section 2 | Owner decision (#418) |
| Presets | `daily`: HTF the trade-date daily bar, ITF 60, LTF 15 minutes. `hourly`: HTF 60, ITF 15, LTF 5 minutes | T28a section 4; `src/engine/market.js` |
| Data | Databento GLBX.MDP3 `ohlcv-1m`, `definition` and `statistics` for ES, NQ and GC, fetched with `scripts/data/fetch-databento-futures.js` ([cme-futures-data.md](../cme-futures-data.md)) from 2018-12-01 to 2026-12-07 00:00 UTC (`--to` exclusive). On 2026-12-08 Databento's data ended partway through 2026-12-07, so the fetch ends at the last whole UTC day. Futures bars are read only through the read guard of #423 (`loadFuturesBars`). The freeze block records the sha256 of the dataset's top-level `manifest.json` | One data set for every run; the data stays out of the repo |
| Warm-up | From 2018-12-01 at the earliest | The first day fetched |
| Research window | 2019-05-01 00:00 UTC to 2025-12-01 00:00 UTC. All selection and every OOS figure come from it | #418 (the coordinator, under the owner's delegation); the same start as the go/no-go test |
| Holdout | 2025-12-01 00:00 UTC to 2026-12-07 00:00 UTC (371 days), read at most once (section 7) | The futures boundary of #418 and #423 |
| Session | The full Globex session for zones, scores, orders and fills. The RTH of section 2 is used only by the gap setups and the first-hour flag (P15) | The session model ([futures-session-model.md](../research/futures-session-model.md), section 1) |
| Starting equity | USD 1,000,000 per cell, fresh in every window | Sizing rounds down to whole contracts (T28a rule 6.4). A large account keeps that rounding from skipping trades or cutting risk far below 1%. R multiples, which decide criteria A, do not depend on it |
| Risk | `riskPct` 0.01 (P17). The engine's other sizing guards and the risk limits of go/no-go section 1 ("Risk limits in force during every backtest") run unchanged in every cell, and its halt rule (item 2 there) applies to every cell's test windows and holdout run | One account per cell, as the engine runs |
| Costs | Fees per contract per side, slippage 2 ticks (section 5) | Section 5 |
| Fill rules | `fillRule: trade_through` (a resting limit fills only when price trades through it), `sameBarMode: pessimistic`, `restingGapFill: limit`, a stop-market fills at the worse of the stop and the open, an order placed on bar t can fill from bar t+1 | The go/no-go defaults ([backtest-simbroker.md](../backtest-simbroker.md)). **T28a rule 2.1's touch fill (a limit fills when the low reaches it) is not used in this test**: a touch fill assumes the order was first in the queue, which flatters every limit entry |
| Engine commit | Every run, the scoring and the holdout read are made at one commit, the freeze PR's merge commit (the run commit of section 10) | A result must come from one code base |

## 2. Sessions, RTH and rolls

- **Trade date and daily bar.** A session runs 17:00 CT to 16:00 CT and belongs to the date on which it ends; the
  `daily` preset's HTF bar is one trade date (`src/backtest/cmesessions.js`, [cme-sessions.md](../cme-sessions.md)).
- **Holidays.** Trading days come from the data. `assertReconciled` (`src/backtest/cmecalendar.js`) must pass on the
  research window before any run; a weekday with no bars and no calendar entry stops the test (go/no-go section 4,
  "Time caps": a data gap is never re-run).
- **Front month and roll.** `frontMonthSchedule` (`src/backtest/cmerolls.js`): decide at a session's close, effective
  at the next open, roll to the next contract when its volume in the session just ended is higher, never roll back.
  Cycles held, as [cme-sessions.md](../cme-sessions.md) gives them: ES and NQ March, June, September, December; GC
  February, April, June, August, December. `refuseDays` 5: a contract is never held on its last 5 trade dates, counted
  back from the last trading day (ES, NQ) or from first notice day (GC), and the roll is forced there.
- **Prices.** Zones are read on the difference back-adjusted series; orders and fills are on the held contract,
  unadjusted; a roll closes and reopens any position at the next open and re-places its stop and target shifted by the
  roll difference (session model section 4; #424 part b).
- **RTH for ES and NQ: 08:30 to 15:00 CT** (P20, the coordinator's ruling of 2026-12-08). CME defines no RTH for these
  contracts; 15:00 CT is the cash equity close. CME's own daily settlement for both contracts uses that time: the
  settlement period is 14:59:30 to 15:00:00 CT (CME Group Client Systems Wiki, "E-Mini Standard and Poors 500
  Futures", https://cmegroupclientsite.atlassian.net/wiki/display/EPICSANDBOX/E-Mini+Standard+and+Poors+500+Futures,
  and "E-Mini Nasdaq-100 Futures", https://cmegroupclientsite.atlassian.net/wiki/display/EPICSANDBOX/Nasdaq-100,
  both read on 2026-12-08). Before 26 October 2020 the window ended at 15:15:00 CT, according to a search summary of
  CME notice SER-8591 (https://www.cmegroup.com/notices/ser/2020/09/SER-8591.html), which did not answer a direct
  request on 2026-12-08, so that history is unverified. It does not change the rule: the prior close of T28a rule
  5.3 is the last 1-minute bar ending at or before 15:00 CT on every date, before and after 2020. **No 15:15 CT
  sensitivity run is made**: it would add trials (section 3).
- **GC has no RTH here**, so the gap setups are off for GC (P14).

## 3. The candidate and its grid

There is one candidate: the T28 engine with `scoreMode: 'ota'` (#421) and the confirmation entry and stacked-zone
choice of #422, with `contextRules`, `zoneDetection`, `freshnessRules`, `scoringRules`, `sizingMode`, `exitRules` and
`marketSetup` on `spec`, `exitPlan: 'plan1'` (T28a rule 6.3: the target is 3R even when the chart offers more; `plan2`
is refused by P21 and `zone_target` would break rule 6.3), `trailMode: 'off'` and `stopBufferTicks` 2. It runs on all
six cells. Nothing else is a candidate, and no reference run is made: every extra configuration adds to N.

Every open parameter of T28a section 7:

| # | Parameter | Value in this test | Reason |
|---|---|---|---|
| P1 | `otaLimitMinScore` | 9 | S1 page 4: 9 or 10 is a limit entry |
| P2 | `otaConfirmMinScore` | 8; 7 is no trade | The sheet's confirmation line; reading 7 as a trade would take the weaker reading of an ambiguous line |
| P3 | Time point: most base candles for 1 point | **grid: 6, 3** | The sources disagree (S1: 3 to 6; W: 3 or fewer is Best, 4 to 6 Good). It moves setups across the 8 and 9 lines, so it changes which trades exist |
| P4 | Profit margin: R for 1 point | 2.0 | Inert: P21 and rule 6.2 make every traded setup score 2 on rule 1.2 |
| P5 | Curve and trend timeframes | HTF curve, ITF trend | The preset roles; no new detector |
| P6 | Arrival rule | No new opposing zone | S1 page 103; the alternative (an ATR-speed rule) has no source number |
| P7 | `stackGap` | 0.5 x the inner zone's height | T28a default. It acts only when zones stack; a grid axis here would double the trials for a rule few setups reach |
| P8 | Stack entry | Outermost zone | S1 page 323 |
| P9 | Confirmation order | Market, next 1-minute open | Today's engine; S1 page 7 accepts any fixed rule |
| P10 | `confirmationMaxSlipR` | 0.25 | Today's default |
| P11 | Gap reference | Prior RTH close to RTH open | S1 measures gaps from the prior close |
| P12 | Minimum gap | 0.25 x daily ATR(14) | T28a default. Gaps are an ES and NQ setup only, checked once per trade date: a small share of setups |
| P13 | Gap trend filter | Not against the ITF trend | S1 pages 104, 105 and 110 |
| P14 | GC RTH open | None: gap setups off for GC | No verified GC RTH |
| P15 | `firstHourMode` | `record` | `bonus` breaks the 10-point map; `filter` cuts trades. Recorded and reported, decides nothing |
| P16 | Professional gap | Off | No source defines the "prior move" |
| P17 | `riskPct` | 0.01 | S1 page 148; the engine default |
| P18 | Stop buffer, ATR term | **grid: 0.1, 0.25** (`stopBufferAtr`); the 2-tick floor stays | No source number. 0.1 is the default; 0.25 asks whether stops just past the distal line are taken by noise. The go/no-go G1 grid used the same two values |
| P19 | `minRewardRiskRatio` | 3 | S1 page 9; S2 page 4 |
| P20 | ES and NQ RTH | 08:30 to 15:00 CT | Section 2 |
| P21 | `ota` exit rules | Requires `exitRules: 'spec'`; refuses `exitPlan: 'plan2'` | T28a: the 3:1 minimum has no Plan #2 exception |
| P22 | Gap entry type | Market at the next open, any score of 8 or more | Price is already in the zone at the open |

**The grid: 2 x 2 = 4 parameter sets**, listed in this order (the order decides the last tie-break): c01 P3 6 with
P18 0.1 (every T28a default); c02 P3 6 with 0.25; c03 P3 3 with 0.1; c04 P3 3 with 0.25. Each config sets
`maxCandidates` 4, so a config cannot grow without failing the command.

**Trials this implies.** Each cell's walk-forward trains all 4 sets in each of its 22 folds: 6 x 4 x 22 = 528
training runs, plus at most 6 x 22 = 132 test runs and at most 132 doubled-cost test runs. As go/no-go section 4 B1
counts them (one configuration per family, strategy, parameter set and fold layout), the six selection walk-forwards
are **24 configurations**, and every doubled-cost and holdout run adds its own. The selection rule handles that count
in four places, all fixed here: (1) inside a fold, a set is chosen on training trades only and judged only on the next
test window, so the OOS record never saw its own selection; (2) the deflated Sharpe ratio (B1) takes N from the whole
ledger, every BTC family included (110 distinct configurations at the go/no-go freeze, more since), plus these 24, so
N errs high; (3) the probability of backtest overfitting (B2) measures what choosing among the 4 sets costs; (4)
the SPA test (B3) compares the result with random entries. A grid of 4 rather than 8 or 18 keeps the selection's own
optimism small. Only one decision is taken on the pooled result (section 6), so the six cells are not six chances to
pass.

**Already seen.** No ES, NQ or GC result of any S/D configuration exists. The BTC results were known when this grid was
chosen: every BTC training score of the documented strategy was below 0 for both stop buffers. The two values of P18
were taken from the go/no-go grid, not from a BTC result that favoured one of them.

## 4. Selection

Each cell runs its own walk-forward, with go/no-go section 3's rule and these settings:

| Setting | Value |
|---|---|
| `mode`, `trainMonths`, `testMonths` | `rolling`, 12, 3 |
| `from`, `to` | 2019-05-01, 2025-12-01; window edges at 00:00 UTC on the first of a month. An edge can fall inside a Globex session; a trade belongs to the window in which it enters |
| Folds | 22. Fold 1 trains 2019-05-01 to 2020-05-01 and tests to 2020-08-01; fold 22 trains 2024-08-01 to 2025-08-01 and tests 2025-08-01 to 2025-11-01. 2025-11-01 to 2025-12-01 is in no window: the next test window would end inside the holdout |
| OOS span | 2020-05-01 to 2025-11-01, 66 months |
| `selection` | `profit_score`: the lower bound of the 95% weekly block bootstrap of the training trades' mean R, capped at the mean |
| `minTrainTrades`, `minTrainExpectancyR` | 30, 0 |
| Ties | More training trades, then the set listed first |
| Nothing selectable | The fold is **flat**: zero trades and zero return over its 3 months, kept in the stitched result |

No state crosses a window edge, and a trade still open at a window's end is marked at the last replayed close
([backtest-walkforward.md](../backtest-walkforward.md)). A cell's holdout parameter set is the one selected in its fold
22; if fold 22 is flat, the latest fold that was not flat; if every fold is flat, the cell has no holdout run and adds
no holdout trades.

## 5. Costs

- **Fees, fixed here** (USD per contract per side; the coordinator's rule of 2026-12-08): for each product, the
  higher all-in fee across the public sources found, rounded up to a multiple of $0.05. CME's own fee pages answered
  HTTP 403 on 2026-12-08, so no figure is verified against CME. That does not hold the test back, because the rule
  errs on the costly side. A verified CME figure found later that is higher goes in the report as a limitation; the
  fixed fee does not change.

  | Product | Source 1: retail broker table | Source 2: Interactive Brokers | Fixed fee per side | Doubled | Slippage per fill |
  |---|---|---|---|---|---|
  | ES | 1.38 exchange + 0.01 NFA + 0.49 commission = 1.88, plus clearing of at most 0.40 = 2.28 | 0.85 commission + 1.38 exchange + 0.00 clearing + 0.02 regulatory = 2.25 | **2.30** | 4.60 | **2 ticks**: 0.50 points, USD 25.00 per contract; doubled 4 ticks |
  | NQ | 1.38 + 0.01 + 0.49 = 1.88, plus clearing of at most 0.40 = 2.28 | 0.85 + 1.38 + 0.00 + 0.02 = 2.25 | **2.30** | 4.60 | **2 ticks**: 0.50 points, USD 10.00 per contract; doubled 4 ticks |
  | GC | 1.65 + 0.01 + 0.49 = 2.15, plus clearing of at most 0.40 = 2.55 | 0.85 + 1.65 + 0.00 + 0.02 = 2.52 | **2.55** | 5.10 | **2 ticks**: 0.20, USD 20.00 per contract; doubled 4 ticks |

  Source 1: https://www.discounttrading.com/commission-rates.html, read on 2026-12-08: non-member rows, the
  lowest-volume commission tier; the page says clearing is not in its totals and runs $0.05 to $0.40 per side, so
  the upper end is added. It is the table PR #446 (#436, open on 2026-12-08) puts in `FEES` in
  `src/backtest/cmecontracts.js`.
  Source 2: Interactive Brokers, https://www.interactivebrokers.com/en/pricing/commissions-futures.php (the ES
  worked example and the 0.85 commission for up to 1,000 contracts a month) and
  https://cdcdyn.interactivebrokers.com/en/accounts/fees/COMEX.php (GC exchange fee 1.65, non-member). Both pages
  answered HTTP 403 to this document's author on 2026-12-08; the figures were read that day from a web search's
  summary of them, and the ES exchange fee of 1.38 and the 0.85 commission match what PR #446 read from the first
  page the same day. NQ takes the ES exchange fee, as source 1 lists it; GC takes source 2's ES clearing and
  regulatory fees, because no GC row of source 2 was read. The run configs (F8) pass these fixed fees, not
  whatever `FEES` holds at the run commit.
- **Slippage: 2 ticks** (the table) on every market, stop-market and roll fill, and none on a
  resting limit, which fills at its price. Why: the go/no-go value, the harsher end of the plan's 1 to 2 ticks, for
  three of CME's most traded contracts.
- **Rolls** are two fills, closing the old contract and opening the new one; each pays the fee and the slippage above.
- **Doubled costs** (A6, C4): the doubled fees of the table and 4 ticks of slippage.

## 6. Pass criteria and which result decides

**The pooled result decides.** The test passes out of sample when the pooled result meets every criterion of go/no-go
section 4 that applies, as changed below, **and** A8. Every criterion is also computed per instrument and per cell and
printed; those figures decide nothing except through A8. Why pooled: the owner's question is one yes or no for the
method on its markets, and pooling gives the one test with the most trades. Deciding per instrument would give three
chances to pass by luck (six per cell); a pass on one of them would need a correction the go/no-go bar does not have.
Why A8: a pooled pass could be carried by one market. A8 asks each market to point the same way, without a
significance test each third of the sample is too small to pass.

**Changes to go/no-go section 4**, each written here before any read:

| Item | Go/no-go | Here | Why |
|---|---|---|---|
| A1 to A7 | One candidate's stitched trades | The pooled stitched trades of all six cells, in exit-time order | One decision |
| A7 pooled | Per test run | Seed s's pooled value is the total R over the total trades of seed s in every test run of every cell; both entry models | Go/no-go's stitching rule, extended across cells |
| **A8 (new)** | none | Each instrument's OOS total R, its two cells together, is above 0. An instrument with no OOS trade fails | Above |
| B1 | N over the ledger | The same N and V; the series is the pooled weekly net R | No change to N |
| B2 | One G1 matrix | One matrix: a column per parameter set (4); each column the weekly sum of that set's training R over all six cells, on the non-overlapping training windows of folds 1, 5, 9, 13, 17 and 21 (2019-05-01 to 2025-05-01); S = 16 | The pooled cost of choosing among the 4 sets |
| B3 | Against random entry | Pooled weekly R against the pooled random-entry weekly series (primary model); 10,000 resamples, seed 1, mean block length ceil(n^(1/3)) weeks; the candidate set is that one pooled series | As go/no-go |
| C1 to C4 | Daily BTC returns, sqrt(365) | Daily USD returns of the **combined account**: the six cells' summed USD P&L over their summed equity at the previous daily point. Daily points are CME trade-date closes on which any cell had a session; sqrt(252). Returns are taken inside each test window and joined in fold order, a flat fold adding zeros (go/no-go section 4C), so the equity reset at a window edge makes no return. C3 by calendar year of the trade date | Futures settle in USD; about 252 trade dates a year. The sign of C1 does not depend on the scale |
| D | Trend and long-only strategies | Does not apply | The strategy is long and short; a flat USD account holds no market exposure |
| A2, A3 floors | 100 trades, 30 weekly blocks | The same, on the pooled trades | No change |

A halt in any cell's test window fails A4 and C2 for the pool, as go/no-go section 1 item 2 says.

**Prerequisites before the freeze.** Each is merged in its own reviewed PR; the freeze block names the merge commits.

| # | Prerequisite |
|---|---|
| F1 | #421: the `ota` score mode; and #439: the run config carries `otaTimeMaxBars` (P3), in the parameter hash |
| F2 | #422: confirmation entry and stacked-zone choice (P7 to P10) |
| F3 | #423: data fetch and the read guard (`loadFuturesBars`) |
| F4 | #424 parts b and c: rolls, held-contract fills, per-contract fees, the trade-date daily bar, the gap and first-hour setups; a run and walk-forward over CME data in USD |
| F5 | #436 (PR #446): per-contract fees in the broker; the run configs pass the fixed fees of section 5 |
| F6 | #440, futures scoring: A1 to A8, B1 to B3 and C1 to C4 per cell, per instrument and pooled, as this section defines them, including the doubled-cost re-runs and the random-entry baselines on CME data |
| F7 | #441, the holdout command of section 7: one invocation, every cell with a holdout set, the approval id of section 7, and a committed record of the one read |
| F8 | #440: the six configs under `backtests/futures-sd/`, written from sections 1 to 5 with no other choice |

If a prerequisite PR finds a formula here that cannot be built as written, the fix is a reviewed change to this
document before the freeze, made while no trial of a `fsd-` family exists in the ledger.

**Runs, ids and caps.** Families and writers `fsd-<root>-<preset>` (for example `fsd-es-daily`), run ids
`fsd-<root>-<preset>-a1`, logs under `fsd-logs/`; scoring `fsd-score-a1`; the holdout `fsd-holdout-a1`. Caps: 24 h for
each walk-forward, 4 h for every other command, under `timeout --signal=TERM`. Reaching a cap, a halt, a re-run and a
hang follow go/no-go section 4 ("Time caps", "Re-runs") and section 9 ("Running and watching the long command"), with
the coordinator's comment on #418 in place of #71: one `-a2` re-run, only for a cause outside the strategy and the code.

## 7. The holdout protocol

1. **Order.** The OOS stage finishes, and the results PR commits every OOS figure and each cell's holdout parameter
   set, and merges. **The holdout is read only if the pooled OOS result passes.** Otherwise it stays unread and the
   fail sentence of section 8 is printed: no holdout figure could change a fail (section 8), so reading it would spend
   the year for nothing.
2. **One read, approval id `t28-futures-sd-holdout-2026-12-08`.** This document names that id; the freeze block repeats
   it. One invocation of the holdout command (`fsd-holdout-a1`, never a second attempt) runs every cell that has a
   holdout set, once, at the run commit of section 10, over 2025-12-01 00:00 UTC to 2026-12-07 00:00 UTC, with
   warm-up bars from before the boundary. Only trades entered at or after the boundary count. The read guard of #423
   checks the id but keeps no log, so the one-read rule rests on this procedure and the record of F7, committed with
   the report.
3. **Holdout result, pooled** (go/no-go section 5 item 3, in USD): **consistent** when H1 mean R above 0, H2 the
   combined account's Sharpe ratio above 0, H3 its maximum drawdown at most 20%, H4 mean R above the random-entry
   median (primary model) and H5 no halt all hold; **too few trades to tell** with fewer than 30 pooled trades (checked
   first); **inconsistent** otherwise; **not run** when no cell has a holdout set or the run did not finish.
   Per-instrument figures are printed and decide nothing.
4. **No change afterwards** to any parameter, criterion or sentence, and **no second read**, under any id. A failed
   read is reported as it is, and the holdout is spent.

## 8. The verdict

The test **passes** only when the pooled OOS result passes (section 6) and the pooled holdout result is consistent.
Every other outcome fails, including "too few", a cap, an engine error, a data gap, and a holdout result other than
consistent. There is no second test.

The report prints exactly one of these two sentences, with `<...>` filled from the outputs:

- **Pass:** "The OTA-aligned supply/demand strategy passes the pre-registered futures bar on ES, NQ and GC: out of
  sample (`<n>` trades, profit score `<x>` R) and on the holdout (`<m>` trades, mean `<y>` R). This is a reason to put
  test-network runs (#404) to the owner, not to trade real money."
- **Fail:** "The OTA-aligned supply/demand strategy does not pass the pre-registered futures bar on ES, NQ and GC
  (`<reason>`). As the owner decided on 2026-12-08, supply/demand work stops here: no further supply/demand variant is
  tested, and #404 is closed."

`<reason>` is the first that applies: "not tested to completion: `<what stopped>`"; "too few out-of-sample trades:
`<n>` in `<w>` weeks"; "not profitable net of costs out of sample: `<m>` R per trade"; "below the bar out of sample:
`<failed criteria>`"; "the holdout had too few trades to confirm it: `<n>`"; "the holdout contradicted it:
`<failed checks>`"; "the holdout run did not finish: `<error>`". Below the sentence the report prints the per-instrument
and per-cell figures as information; they cannot change it.

## 9. What the result will and will not mean

- **Three markets, one venue, two presets, one grid of 4.** A fail is a result for these rules on ES, NQ and GC; a
  pass is a reason for test-network runs, not for real money, which is the owner's decision.
- **A simulated broker.** Fills on trade-through only; no queue, partial fill or margin model; fees and slippage are
  this document's assumptions. Every figure is a replay.
- **Rules marked "assumption" in T28a** (rules 1.1, 1.3, 1.6, 5.4) are tested at the readings fixed here.
- **Multiple testing is corrected only for what the ledger records.** Runs made outside it are invisible to N.
- **Pooled trades are not independent.** The daily and hourly cells of one instrument can trade the same zones, and
  ES and NQ move together, so 100 pooled trades are fewer than 100 independent observations. The weekly block
  bootstrap and the weekly series of B1 and B3 absorb part of this, not all.
- **Two drawdowns.** A4 is the drawdown of the pooled trades at 1% risk each, taken one after another; C2 and H3 are
  the drawdown of the combined account, in which each trade risks 1% of one cell's equity, about a sixth of the
  total. They are different numbers, and A4 is the harsher.

## 10. Freeze

The freeze PR adds one block at the end of this section, between the two marker lines that
`src/backtest/futuresguard.js` (#423) parses, and changes nothing else in this document. Its lines:

- the approval id line in the guard's format, naming `t28-futures-sd-holdout-2026-12-08`;
- the frozen commit line in the guard's format: the master commit the freeze PR branches from;
- the freeze date (UTC);
- the merge commits of F1 to F8;
- the sha256 of the dataset's top-level `manifest.json`, and its fetch window (2018-12-01 to 2026-12-07 00:00 UTC);
- the sha256 of each config under `backtests/futures-sd/`;
- the host (CPU model, vCPUs, memory, Node version).

Two commits are named, as in the go/no-go freeze. The **frozen commit** is the one the block records: the master
commit the freeze PR branches from. The **run commit** is the freeze PR's merge commit, which cannot be written into
its own block. Every `fsd-` run, the scoring and the holdout read use the run commit, with a clean tree. The freeze PR
changes only this document, so the code of the two commits is identical: the results PR shows that
`git diff <frozen commit> <run commit>` touches only this file, and the report records the run commit. The marker text
is not written anywhere in this document before the freeze, because the guard accepts exactly one pair.
