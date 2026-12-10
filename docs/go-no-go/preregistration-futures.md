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
go/no-go test was frozen in its own PR. The first freeze PR (#591) added that block and changed no other line of this
document. Any other change after the freeze invalidates the test, except the second amendment and the re-freeze below,
which the coordinator ruled after the first run attempt and before any statistic (section 6, "The first run attempt and
the second amendment"), and the third amendment and the third freeze, ruled after the `-a2` run stopped on a pipeline
gap and before any score (section 6, "The `-a2` run, a pipeline gap and the third amendment").

**Amended before the freeze.** The first amendment PR (#587), merged before the first freeze PR, wrote into this text
every coordinator and owner ruling made since PR #448 (section 6, "Amendments before the freeze"). By then the
research-window data had been read for data checks only (calendar, specifications, roll anchors, missing minutes, roll
references, the GC start), each result kept privately (Databento licence; rulings 292 and 293). No holdout bar had been
read, and no strategy result of any S/D configuration on real ES, NQ or GC data existed (the timing runs of #528 and
#570 used synthetic data). The first run attempt then stopped on an engine error in its first cell's first training
window, before any metric; while finding the cause, the operator read a few engine event lines of that real-data
training window (refused brackets and loss-streak pauses), and no metric. The second amendment and the re-freeze PR
followed, before any statistic existed (section 6). The `-a2` run then finished one cell's walk-forward and stopped when
that cell's doubled-cost run refused an input the text covers; no score was run. The third amendment encodes the
pre-registered text for that case and adds a procedure step the criteria already required (section 6). No holdout bar
has been read.

Words used below. A **cell** is one instrument with one preset: ES, NQ and GC with `daily` and `hourly` make six. A
**parameter set** is one row of the grid of section 3. **OOS** is a cell's stitched test windows (section 4).
**Pooled** means all six cells together; **per instrument** means one instrument's two cells together. "Go/no-go
section N" means section N of [preregistration.md](preregistration.md).

## 1. Scope and data

| Item | Fixed value | Why |
|---|---|---|
| Instruments | ES (E-mini S&P 500), NQ (E-mini Nasdaq-100), GC (gold), CME Globex outright futures, the held contract of section 2 | Owner decision (#418) |
| Presets | `daily`: HTF the trade-date daily bar, ITF 60, LTF 15 minutes. `hourly`: HTF 60, ITF 15, LTF 5 minutes | T28a section 4; `src/engine/market.js` |
| Data | Databento GLBX.MDP3 `ohlcv-1m`, `definition` and `statistics` for ES, NQ and GC, fetched with `scripts/data/fetch-databento-futures.js` ([cme-futures-data.md](../cme-futures-data.md)) from 2018-12-01 to 2026-12-07 00:00 UTC (`--to` exclusive). On 2026-12-08 Databento's data ended partway through 2026-12-07, so the fetch ends at the last whole UTC day. Futures bars are read only through the read guard of #423 (`loadFuturesBars`), settlements only through `loadFuturesSettlements`. The final dataset's top-level `manifest.json` has sha256 `0d1d18c9659897927c177f6603991b3c088004b10e029ac8981f4166a164ec98` (fetch window 2018-12-01 to 2026-12-07 00:00 UTC); the freeze block records it again | One data set for every run; the data stays out of the repo, and every record derived from it lives in the private records store (section 7) |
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
- **Session closes** (coordinator ruling of 2026-12-08, under rulings 269 and 293; #571, PR #578). A holiday or early
  session close stays in the code only when a CME document states it: the CME Globex holiday schedules of 2018 to 2023
  and Special Executive Reports SER-8289 and SER-9499R (`CME_SCHEDULES` and `CLOSE_RULES` in
  `src/backtest/cmecalendar.js`; table and URLs in [cme-sessions.md](../cme-sessions.md)). On a date no listed document
  covers, the close is the 2018 to 2023 rule pattern, labelled `rule` in `closeSources`. A close neither gives is an
  entry of the dataset's private calendar overlay, committed to the private records store and listed by its salted
  sha256 in `eval/futures-records.sha256`; its dates and closes never enter this repository. Every walk-forward,
  doubled-cost run and the holdout read check the overlay against that digest before any bar is read
  (`OVERLAY_HASH` and the other codes of cme-sessions.md). The move was checked against the reconciled calendar of
  the research window; result kept privately.
- **Days of mourning** (#497, superseded by #571). ES and NQ close at 08:30 CT on 2018-12-05 (CME SER-8289) and
  2025-01-09 (CME SER-9499R). #497 first cited both notices from secondary sources; #571 read both in full through
  their Internet Archive copies, so both are primary
  ([research/cme-calendar-check.md](../research/cme-calendar-check.md)).
- **Front month and roll.** `frontMonthSchedule` (`src/backtest/cmerolls.js`): decide at a session's close, effective
  at the next open, roll to the next contract when its volume in the session just ended is higher, never roll back.
  Cycles held, as [cme-sessions.md](../cme-sessions.md) gives them: ES and NQ March, June, September, December; GC
  February, April, June, August, December. `refuseDays` 5: a contract is never held on its last 5 trade dates, counted
  back from the last trading day (ES, NQ) or from first notice day (GC), and the roll is forced there.
- **GC first notice day: the rule's date** (#499, PR #506). No definition field carries it. It is the last business
  day of the month before the delivery month, from the code's holiday table; one secondary source states the same rule
  (cited in research/cme-calendar-check.md), and no CME page could be read. `rollAnchorVerified` stays false for GC.
  The ES and NQ anchors are the data's own expiration, checked against the third-Friday rule; result kept privately.
  A CME date read later that differs is reported as a limitation (section 9); the rule does not change.
- **The start contract** (#560, PR #565; coordinator ruling of 2026-12-08 20:05 UTC). With no earlier roll, a series
  starts on the volume leader of its first loaded trade date among the contracts with at least 5 trade dates left
  before their anchor (GC: before first notice), so an expiring leader is skipped and the series starts on the next
  listed contract. It reads that one date's volume, known at its close: a one-session look-ahead on the choice of the
  start contract only. If none qualifies the start refuses (`CONTRACT_EXPIRING`). The GC window starts where the skip
  fires were checked on research-window data; result kept privately.
- **Prices.** Zones are read on the difference back-adjusted series; orders and fills are on the held contract,
  unadjusted; a roll closes and reopens any position at the next open and re-places its stop and target shifted by the
  roll difference (session model section 4; #424 part b).
- **The roll reference** (coordinator rulings of 2026-12-08 18:12 UTC and 19:17 UTC, option 1 each, under ruling 269;
  #555, PR #556). Each roll's difference is the final settlement spread, old contract minus new, of the trade date the
  roll was decided in (`decisionDate`), read through `loadFuturesSettlements` (`src/backtest/cmesettleref.js`). Why:
  the check of #547 ([PR #552](https://github.com/gitchrisqueen/trading-app/pull/552)) found that the minute-based
  gap did not agree with the exchange's settlement spread on every roll; detail kept privately. No tolerance was
  widened.
  - **Publication time, an assumption.** The dataset holds no publication time, so each settlement is taken as
    published at a fixed US Central time on its trade date: **GC 12:35 CT, ES and NQ 15:30 CT** (`PUBLISHED_AT_CT`).
    The value used is the final-flag settlement; the assumption is that the price public at that time equals it. That
    was checked on the research window against the raw `statistics` records; result kept privately. It cannot be
    checked on holdout rolls before the read; section 7 item 5 checks it after the read, as evidence only.
  - **Causality.** A settlement whose assumed publication time is at or after the roll's fill (the next session's
    17:00 CT open) is refused (`SETTLEMENT_AFTER_FILL`), and the run stops.
  - **Fallback, counted.** When either leg has no final settlement for that trade date, the roll keeps the
    reference-minute gap (`backadjust.js`). Every fallback is counted per root in the run manifest
    (`futures.roll_reference`). The research-window fallback count is kept privately.
  - Fills at a roll are unchanged: two fills at the next open, each paying the fee and slippage of section 5.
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
- **A gap needs a whole prior RTH** (coordinator ruling of 2026-12-08; #513, PR #516). A trade date gives no gap setup
  when its prior RTH has more than `maxMissingMinutes` minutes with no bar (`gapSkipped` `'prior-rth-incomplete'`),
  and, whatever that allowance, when the prior date lacks the bar of its last RTH minute (14:59 CT on a full day, its
  own last minute on an abbreviated one; `'prior-close-bar-missing'`). The rule, fixed before any count was read:
  `maxMissingMinutes` per root is the smallest whole number of minutes that keeps at least 95% of the research window's
  full-calendar days, and a value above 15 for any root goes back to the coordinator. The values it gave are **0 for
  ES, NQ and GC** (`PRODUCTS[root].maxMissingMinutes` in `src/backtest/cmecontracts.js`). The counts behind them were
  checked; result kept privately (rulings 292 and 293). GC was counted on a provisional 07:20 to 12:30 CT window, which
  is not a verified GC RTH; GC builds no gap setup (P14), so its value decides nothing.
- **Late open** (P23). A trade date whose first RTH bar starts after 08:35 CT has no gap setup.
- **GC has no RTH here**, so the gap setups are off for GC (P14).

## 3. The candidate and its grid

There is one candidate: the T28 engine with `scoreMode: 'ota'` (#421) and the confirmation entry and stacked-zone
choice of #422, with `contextRules`, `zoneDetection`, `freshnessRules`, `scoringRules`, `sizingMode`, `exitRules` and
`marketSetup` on `spec`, `exitPlan: 'plan1'` (T28a rule 6.3: the target is 3R even when the chart offers more; `plan2`
is refused by P21 and `zone_target` would break rule 6.3), `trailMode: 'off'` and `stopBufferTicks` 2. It runs on all
six cells. Nothing else is a candidate, and no reference run is made: every extra configuration adds to N.

Every open parameter of T28a section 7 (P7 worded as the spec after PR #455; P13 and P23 as the spec after PR #460,
coordinator rulings of 2026-12-08 on #457):

| # | Parameter | Value in this test | Reason |
|---|---|---|---|
| P1 | `otaLimitMinScore` | 9 | S1 page 4: 9 or 10 is a limit entry |
| P2 | `otaConfirmMinScore` | 8; 7 is no trade | The sheet's confirmation line; reading 7 as a trade would take the weaker reading of an ambiguous line |
| P3 | Time point: most base candles for 1 point | **grid: 6, 3** | The sources disagree (S1: 3 to 6; W: 3 or fewer is Best, 4 to 6 Good). It moves setups across the 8 and 9 lines, so it changes which trades exist |
| P4 | Profit margin: R for 1 point | 2.0 | Inert: P21 and rule 6.2 make every traded setup score 2 on rule 1.2 |
| P5 | Curve and trend timeframes | HTF curve, ITF trend | The preset roles; no new detector |
| P6 | Arrival rule | No new opposing zone | S1 page 103; the alternative (an ATR-speed rule) has no source number |
| P7 | `stackGap` | 0.5 x the height of the stack's current outer zone (`otaStackGapFraction`), recomputed as the stack grows | T28a default. It acts only when zones stack; a grid axis here would double the trials for a rule few setups reach |
| P8 | Stack entry | Outermost zone | S1 page 323 |
| P9 | Confirmation order | Market, next 1-minute open | Today's engine; S1 page 7 accepts any fixed rule |
| P10 | `confirmationMaxSlipR` | 0.25 | Today's default |
| P11 | Gap reference | Prior RTH close to RTH open | S1 measures gaps from the prior close |
| P12 | Minimum gap | 0.25 x daily ATR(14) | T28a default. Gaps are an ES and NQ setup only, checked once per trade date: a small share of setups |
| P13 | Gap trend filter | Not against the ITF trend; STRONGUP and STRONGDOWN count as Up and Down | S1 pages 104, 105 and 110. The strong trends: coordinator ruling of 2026-12-08 (#457) |
| P14 | GC RTH open | None: gap setups off for GC | No verified GC RTH |
| P15 | `firstHourMode` | `record` | `bonus` breaks the 10-point map; `filter` cuts trades. Recorded and reported, decides nothing |
| P16 | Professional gap | Off | No source defines the "prior move" |
| P17 | `riskPct` | 0.01 | S1 page 148; the engine default |
| P18 | Stop buffer, ATR term | **grid: 0.1, 0.25** (`stopBufferAtr`); the 2-tick floor stays | No source number. 0.1 is the default; 0.25 asks whether stops just past the distal line are taken by noise. The go/no-go G1 grid used the same two values |
| P19 | `minRewardRiskRatio` | 3 | S1 page 9; S2 page 4 |
| P20 | ES and NQ RTH | 08:30 to 15:00 CT | Section 2 |
| P21 | `ota` exit rules | Requires `exitRules: 'spec'`; refuses `exitPlan: 'plan2'` | T28a: the 3:1 minimum has no Plan #2 exception |
| P22 | Gap entry type | Market at the next open, any score of 8 or more | Price is already in the zone at the open |
| P23 | Late open | No gap setup when the first RTH bar starts after 08:35 CT; a bar at 08:35 CT exactly counts | Rule 5.6 expects the 08:31 CT fill. Coordinator ruling of 2026-12-08 (#457) |

**The grid: 2 x 2 = 4 parameter sets**, listed in this order (the order decides the last tie-break): c01 P3 6 with
P18 0.1 (every T28a default); c02 P3 6 with 0.25; c03 P3 3 with 0.1; c04 P3 3 with 0.25. Each config sets
`maxCandidates` 4, so a config cannot grow without failing the command.

**Trials this implies.** Each cell's walk-forward trains all 4 sets in each of its 22 folds: 6 x 4 x 22 = 528 training
runs, plus at most 6 x 22 = 132 test runs and at most 132 doubled-cost test runs. As go/no-go section 4 B1 counts them
(one configuration per family, strategy, parameter set and fold layout), the six selection walk-forwards are **24
configurations**, and every doubled-cost and holdout run adds its own. The selection rule handles that count in four
places, all fixed here: (1) inside a fold, a set is chosen on training trades only and judged only on the next test
window, so the OOS record never saw its own selection; (2) the deflated Sharpe ratio (B1) takes N from the whole ledger,
every BTC family included (110 distinct configurations at the go/no-go freeze, more since), plus these 24, plus 1 for
the failed trial of the first run attempt (section 6), which go/no-go B1 counts as its own configuration because every
failed run does, so N errs high; (3) the probability of backtest overfitting (B2) measures what choosing among the 4
sets costs; (4) the SPA test (B3) compares the result with random entries. A grid of 4 rather than 8 or 18 keeps the
selection's own optimism small. Only one decision is taken on the pooled result (section 6), so the six cells are not
six chances to pass.

**Already seen.** No ES, NQ or GC result of any S/D configuration exists. The BTC results were known when this grid was
chosen: every BTC training score of the documented strategy was below 0 for both stop buffers. The two values of P18
were taken from the go/no-go grid, not from a BTC result that favoured one of them. Before the freeze, research-window
data was read for the data checks named under "Amended before the freeze" above. Set or changed after such a check: the
calendar table (#435, then #571), `maxMissingMinutes` (#513, by a rule fixed before the counts were read) and the roll
reference (#555, after #547), all in section 2. P13 and P23 were ruled on 2026-12-08 at 04:17 UTC (#457), from a code
review on synthetic fixtures, before any bar of the CME data had been read. The ruling chose the 08:35 CT cutoff as
offered in #457; it records no reason for the margin over rule 5.6's 08:31 CT fill, and the margin was not chosen from
data. No count of the dates P23 excludes was seen when it was ruled; any later count is kept privately (rulings 292 and
293). The start contract rule (section 2, #560) came from a synthetic timing run and was then checked on research-window
data. These checks compared prices, volumes or dates of the data with exchange rules; none computed a zone, setup, trade
or return. The first run attempt (section 6, "The first run attempt and the second amendment") produced no metric, R
or trade figure; the operator saw only a few engine event lines of its first training window (refused brackets and
loss-streak pauses). Nothing in this document was set or changed from them: the second amendment changes the run ids
and drops bars that belong to no session, a rule keyed on the trade date and the calendar alone. The `-a2` run (section
6, "The `-a2` run, a pipeline gap and the third amendment") finished one cell's walk-forward, and the operator saw that
it had no selectable parameter set in any fold; its figures are kept privately. The third amendment changes no
parameter, criterion, threshold or sentence of section 8: it makes the tools do what sections 4 and 6 already said
for such a cell, renames that one cell's run, and writes into the run procedure a step that A7 and B3 already needed.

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
| F7 | #441, the holdout command of section 7: one invocation, every cell with a holdout set, the approval id of section 7, and a record of the one read committed in the private records store (#572) |
| F8 | #440: the six configs under `backtests/futures-sd/`, written from sections 1 to 5 with no other choice |

If a prerequisite PR finds a formula here that cannot be built as written, the fix is a reviewed change to this document
before the freeze, made while no trial of a `fsd-` family exists in the ledger. That condition is about real-data
trials. Before the freeze, 11 uncommitted scratch ledgers held fsd- trial lines from synthetic-data timing runs only. No
real-data fsd- trial existed. They were trashed on 2026-12-08 21:22 UTC; a hash manifest is kept privately. (Coordinator
ruling of 2026-12-08 21:22 UTC, quoted in the [ruling index on #418][ruling-index].) Master's `eval/trials` held 0
`fsd-` lines at 5da4e69, the master commit the first amendment last merged (`git grep -c fsd- origin/master --
eval/trials` printed no file), again at 27dafc5, the master commit the second amendment branches from, and at f1a2ab9,
the master commit the third amendment branches from. Since #572 an
`fsd-` trial cannot be written to this repository's ledger at all (`PRIVATE_LEDGER`); it goes to the records store
(section 7).

**The first run attempt and the second amendment** (coordinator rulings of 2026-12-09 14:49, 14:52 and 15:37 UTC, under
ruling 269, quoted in the [ruling index on #418][ruling-index]; #593, PR #594). Written before any statistic of the test
exists:

1. **What happened.** The first run attempt, at run commit afbaad6 (freeze PR #591's merge; frozen commit 9c75455),
   stopped on an engine error 19 seconds into its first cell, `fsd-es-daily-a1`, at that cell's first training window,
   before any statistic was produced. A real 1-minute bar that belongs to no Globex session reached the engine's
   trade-date daily bucket (`sessionBucket`), which threw. The run stopped there, as its driver was built to: no other
   cell started, no walk-forward or doubled-cost run finished, and no metric, R or trade figure was written or printed.
2. **The failed trial is disclosed and counts.** That cell's ledger holds one trial for it, started and then failed,
   with no metric and no R. The line stays in the private ledger in the records store and counts toward N (B1). The
   `fsd-es-daily-a1` folder stays in the store.
3. **What the operator saw.** While finding the cause, the operator read a few engine event lines of that training
   window (refused brackets and loss-streak pauses), and no metric.
4. **The ruling.** The coordinator ruled (14:49 UTC) to fix the cause and freeze again, not to end the test on it; the
   `-a1` stop is treated as a pre-freeze code defect (15:37 UTC). Section 8 is unchanged and applies to every attempt
   from here on, an engine error included. The pass bar is unchanged: go/no-go section 4 as changed above, A8 and
   section 8.
5. **The fix, fixed before any read** (14:52 UTC; #593, PR #594, merge 27dafc5). Every 1-minute bar that belongs to no
   session (no trade date, or a trade date on which the reconciled calendar has the root closed all day) is dropped
   before the engine, never given a trade date, and counted per run in the private run manifest. The rule is the same
   for the research and holdout windows: there is no window-specific branch
   ([futures-run.md](../futures-run.md), "What the run does", step 4). It is a code control in the table below.
6. **A smoke test before the re-run.** A real-data smoke test of every cell's fold loads and session mapping, with no
   strategy evaluation, passed; detail kept privately. It loaded research-window bars only, every range ending before
   2025-12-01 00:00 UTC, through the read guard with no approval id. Such a read writes no access-log line, and no
   holdout bar was read, so item 9 holds.
7. **Ids and the re-run allowance** (15:37 UTC, option (a)). Every run of the test uses `-a2` ids:
   `fsd-<root>-<preset>-a2` for the walk-forwards, `fsd-<root>-<preset>-costs2x-a2` for the doubled-cost re-runs and
   `fsd-score-a2` for the score. `-a2` is every cell's first full attempt. The pre-registered re-run rule applies to it
   as written: one `-a3`, only for a cause outside the strategy and the code. The `-a1` crash is treated as a pre-freeze
   code defect under this ruling and does not use up any cell's re-run.
8. **The "no `fsd-` trial" condition** of the paragraph above is waived for this one disclosed, metric-free trial only,
   by this ruling. Any other `fsd-` trial before the re-freeze would still bar a change to this document.
9. **The freeze again.** The re-freeze PR re-issues the section-10 block with a new frozen commit that contains PR
   #594's merge. The approval id stays `t28-futures-sd-holdout-2026-12-08`. The records store holds no futures access
   log at all (confirmed 2026-12-09), so no approved read was ever made with that id, and the holdout ids stay
   `fsd-holdout-a1` and `fsd-holdout-a2` (section 7 item 2). No `-a2` run starts before the re-freeze PR has merged:
   every run uses its merge commit (section 10).
10. **The store's hashes.** The store's head moved past the hashes published in PR #587: it now holds the failed
    `-a1` cell's records. This amendment publishes the store as it now stands in `eval/futures-records.sha256` (salted
    digests and the store head only), for the record.

**The `-a2` run, a pipeline gap and the third amendment** (coordinator rulings of 2026-12-09 18:14 and 18:56 UTC and
2026-12-10 02:35 UTC, under ruling 269, quoted in the [ruling index on #418][ruling-index]; #598, PR #602; #600, PR
#604). Written before any score of the test exists:

1. **What happened.** The `-a2` run, at run commit 93c6cb6 (re-freeze PR #597's merge; frozen commit b312eca), ran one
   cell at a time, as "Running the cells" below says. A cell's walk-forward finished with exit code 0, and that cell
   had no selectable parameter set in any fold. Its doubled-cost run then refused ("every fold was flat, nothing to
   re-run"), and the score needed a doubled-cost file for every cell, so the frozen tools could not score a run that
   holds such a cell. The run stopped there: no other cell started, and no score was run, so no pooled, per-instrument
   or criterion figure exists. This text does not name the cell; its figures are kept privately.
2. **A gap against the text, not a stop of the test** (18:14 UTC). The text written before any result already says what
   such a cell is: a fold with nothing selectable is flat, "zero trades and zero return over its 3 months, kept in the
   stitched result" (section 4), "never skipped" (go/no-go section 3); in the doubled-cost re-run "a flat fold stays
   flat" (go/no-go section 4); A8 fails an instrument with no OOS trade (above); and a criterion that cannot be computed
   counts as not passing (go/no-go section 4). The walk-forward finished; the refusal came from a tool that did not yet
   do what the text says. The go/no-go test met the same refusal on its all-flat walk-forwards
   ([go/no-go results](../reports/2026-12-05-go-no-go-results.md), section 1). The coordinator ruled to make the tools
   follow the text, then amend and freeze again, and not to end the test on it. The pass bar is unchanged: go/no-go
   section 4 as changed above, A8 and section 8.
3. **#598 (PR #602, merge b2c510e).** A complete walk-forward whose every fold is flat gets an all-flat doubled-cost
   record, built from its own fold records, with no run and no trial; every other refusal of the doubled-cost command
   stays. The score reads such a cell as zero trades and zero return in every week of its test windows. Every criterion
   applies as written, and one that cannot be computed counts as not passing. No criterion or threshold was added or
   changed. The fix encodes the pre-registered text and read no result: its tests use synthetic fixtures only.
4. **#600 (PR #604, merge f3f20d6).** A cell with no test run named no dataset manifest, so its score record could not
   pass the holdout gate's dataset check. Such a cell now names the manifest its own training trials recorded, and they
   must all agree (`FLAT_MANIFEST_MISMATCH` or `FLAT_MANIFEST_MISSING` otherwise), so the gate's dataset check holds for
   every cell. The gate is unchanged.
5. **The replay** (18:14 and 18:56 UTC). The gate's trial-code check (`sameCodeAsHead`,
   `src/backtest/futuresholdout.js`) refuses a trial recorded at an earlier commit whose repository differs from the
   run commit's outside the paths it allows. PRs #602 and #604 changed code, so the finished cell's `-a2` trials would
   be refused. That cell's walk-forward is therefore replayed at the new run commit with an `-a3` id:
   `fsd-<root>-<preset>-a3`, and `fsd-<root>-<preset>-costs2x-a3` for its doubled-cost run. It is ruled a replay forced
   by a pre-freeze defect, not a
   re-run. It is deterministic: the same config, the same dataset and the same walk-forward code (no file the
   walk-forward command requires changed between 93c6cb6 and the new frozen commit; PRs #602 and #604 changed the
   doubled-cost command, the score and their docs and tests). Its `-a2` folder and logs stay in the store, and its
   `-a2` trial lines stay in the private ledger and count toward N as go/no-go B1 counts them. The other five cells
   run as `-a2`, their first full attempt.
6. **The re-run allowance is unchanged.** Each cell keeps one re-run, only for a cause outside the strategy and the
   code: `-a3` for the five `-a2` cells, and `-a4` for the replayed cell. The replay does not use up that cell's
   re-run. The score ids do not change (`fsd-score-a2`, re-run `fsd-score-a3`): no score was run.
7. **The "no `fsd-` trial" condition** above bars a change to this document while an `fsd-` trial exists. The 18:14
   ruling orders this amendment while the replayed cell's `-a2` trials exist, and so waives the condition for those
   trials only, which are disclosed here. Nothing in this amendment was set from them (section 3, "Already seen").
8. **A baselines step the criteria already required** (2026-12-10 02:35 UTC). The score reads each test run's
   `baselines.json`, whose weekly random-entry series is B3's benchmark
   ([eval-futures-score.md](../eval-futures-score.md), "What it needs"); without it B3 cannot be computed, which counts
   as not passing. The written run procedure had no step that makes it. `npm run backtest:baselines -- <test run
   folder>` now runs on every test run of every walk-forward, before the score ("Running the cells" below;
   [futures-run.md](../futures-run.md), "Running the six configs"). The coordinator ruled it "a procedure step that the
   pre-registered A7 and B3 already require, not a new criterion". An all-flat cell has no test run and gets none.
9. **An end-to-end rehearsal on synthetic data** (ruled 18:56 UTC) ran at the candidate freeze commit f3f20d6 before
   this amendment: six synthetic cells, one of them deliberately all-flat, through the walk-forwards, the doubled-cost
   runs, the baselines, a passing score, the gate and a synthetic holdout read, with the store commits, backups, the
   hash file, `--check`, `eval:futures-log --against` and the refusal paths. It used a synthetic approval id and
   synthetic configs in a scratch checkout and store, never the real ones, and read no CME data. It passed; detail kept
   privately. It found the missing baselines step (item 8) and no code defect.
10. **The freeze again.** The third freeze re-issues the section-10 block with a new frozen commit that contains PRs
    #594, #602 and #604 (27dafc5, b2c510e and f3f20d6), a new freeze date and the code-control lines of #602 and #604.
    The approval id stays `t28-futures-sd-holdout-2026-12-08`: the store still holds no futures access log (its
    published hash list names none), so no approved read was ever made. No `-a3` or `-a2` run starts before that PR has
    merged: every run uses its merge commit (section 10).
11. **The store's hashes.** The store's head moved past the hashes published in PR #596: it now holds the `-a2` run's
    records. This amendment publishes the store as it now stands in `eval/futures-records.sha256` (salted digests and
    the store head only), for the record.

**Amendments before the freeze.** The amendment PRs (PR #587, the second amendment after the first run attempt, PR
#596, and the third amendment after the `-a2` run's pipeline gap) made these changes, each from a ruling recorded in
the Decision-Log on 2026-12-08, 2026-12-09 or 2026-12-10: a coordinator ruling
(made under the owner's delegation of #418, ruling 269 where it says so) or the owner's own numbered ruling. The
Decision-Log is private; every ruling below that carries a time, and ruling 297 (3), is quoted without data-derived
values in the [ruling index on #418][ruling-index], with links to the rulings already posted on their issues:

| Change | Where | Ruling | Issue, PR |
|---|---|---|---|
| P7 worded as the spec: the stack's current outer zone | Section 3 | 2026-12-08 12:25 UTC, ruling 269 (wording only: PR #455, merged 04:26 UTC, matched the spec text to the code's rule; no rule changed) | #445, PR #455 |
| P13: STRONGUP and STRONGDOWN count; new P23: late open | Sections 2, 3 | 2026-12-08 04:17 UTC, ruling 269 | #457, PR #460 |
| A gap needs a whole prior RTH and the prior-close bar; `maxMissingMinutes` 0 per root | Section 2 | 2026-12-08 | #513, PR #516 |
| Session closes from CME documents or the rule; private calendar overlay | Section 2 | 2026-12-08, rulings 269 and 293 | #571, PR #578 |
| Days of mourning from CME notices read in full | Section 2 | 2026-12-08 | #497, #571 |
| GC first notice day is the rule's date, secondary-sourced | Sections 2, 9 | 2026-12-08 | #499, PR #506 |
| Start contract skips an expiring leader | Section 2 | 2026-12-08 20:05 UTC | #560, PR #565 |
| Roll reference: settlement spread at an assumed publication time, causality refusal, counted fallback | Sections 2, 7, 9 | 2026-12-08 18:12 and 19:17 UTC, ruling 269 | #555, PR #556 (reason: PR #552) |
| Records derived from the data are private; only their salted hashes and the verdict word are public | Sections 6, 7, 8 | Rulings 292 and 293, 2026-12-08 20:47 UTC | #572, PR #576 |
| The run plan: serial, wrapper, quiet window, disk check, records store | Section 6 | 2026-12-08 20:57 UTC, ruling 269 | #528, PR #567 |
| Doubled-cost re-runs get the 24 h walk-forward cap; the score and every other command keep 4 h | Section 6 | 2026-12-09 00:17 UTC | #528 |
| The holdout command keeps its 4 h cap, from the synthetic score and holdout timing | Section 6 | 2026-12-09 00:17 UTC | #570, PR #585 |
| The records store is backed up after every store commit | Section 6 | Ruling 297 (3), 2026-12-09 00:16 UTC | #580, PR #581 |
| The freeze block also lists the merge commits of the code controls | Section 10 | 2026-12-09 00:17 UTC | #418 |
| The holdout re-run rule replaces "never a second attempt" | Section 7 | 2026-12-08, ruling 269 | #441, #524, #541 |
| The threat model | Section 7 | 2026-12-08 17:04 UTC | #541, #551 |
| Code controls on the one read | Section 6 | 2026-12-08 | Table below |
| The final dataset's manifest sha256 | Section 1 | 2026-12-08 | #484, #498 |
| Second amendment: the first run attempt (frozen commit 9c75455) stopped on an engine error before any statistic; its failed trial is disclosed and counts toward N; what the operator saw | Section 6 | 2026-12-09 14:49 UTC, ruling 269 | #425, PR #591 |
| Second amendment: every bar that belongs to no session is dropped and counted, the same for research and holdout | Sections 6, 10 | 2026-12-09 14:52 UTC, ruling 269 | #593, PR #594 |
| Second amendment: `-a2` ids; `-a2` is every cell's first full attempt, one `-a3` re-run as written; the "no `fsd-` trial" condition waived for the one disclosed trial; the block re-issued with the same approval id | Sections 6, 10 | 2026-12-09 15:37 UTC, ruling 269, option (a) | #425 |
| Third amendment: the `-a2` run stopped after one cell's walk-forward on a pipeline gap; an all-flat walk-forward gets an all-flat doubled-cost record and the score reads a zero-trade cell as the text says; an uncomputable criterion counts as not passing | Sections 3, 6 | 2026-12-09 18:14 UTC, ruling 269 | #598, PR #602 |
| Third amendment: an all-flat cell names its dataset manifest from its own training trials; the gate unchanged | Section 6 | 2026-12-09 18:56 UTC, ruling 269 | #600, PR #604 |
| Third amendment: the finished cell is replayed with an `-a3` id, a pre-freeze defect replay, not a re-run; its `-a2` trials count; its re-run would be `-a4`; the five other cells run as `-a2`; the "no `fsd-` trial" condition waived for its `-a2` trials | Sections 6, 10 | 2026-12-09 18:14 and 18:56 UTC, ruling 269 | #425 |
| Third amendment: a synthetic end-to-end rehearsal at the candidate freeze commit before the third freeze | Section 6 | 2026-12-09 18:56 UTC; accepted 2026-12-10 02:35 UTC, ruling 269 | #425 |
| Third amendment: `npm run backtest:baselines` on every test run before the score, a procedure step A7 and B3 already require, not a new criterion | Section 6 | 2026-12-10 02:35 UTC, ruling 269 | #425 |

[ruling-index]: https://github.com/gitchrisqueen/trading-app/issues/418#issuecomment-7547649018

Fills (trade-through, section 1), the 15:00 CT RTH close with its CME source (section 2) and the fees (section 5) were
already in PR #448 and did not change; the six configs and `PREREGISTERED_COSTS` in `src/backtest/futuresrun.js`
carry ES and NQ 2.30 and GC 2.55 per side and 2 ticks, as section 5 fixes.

**Code controls in the frozen commit.** Each merged before the freeze, so each is in the frozen commit and runs at the
run commit:

| Control | Issue, PR |
|---|---|
| A stop through the market on its entry bar fills at the market, not at the stop (the same-bar stop) | #197, PR #548 |
| Every futures order price is rounded to the root's tick, the trader's conservative way, before the broker (`FuturesConnector._onTick`); a run fails `OFF_GRID` if any order price is refused as off the grid. Proof on synthetic data only: unit tests pin the limit entry, stop, target, confirmation and gap entry on ES, NQ and GC, and one-fold synthetic slices of all six cell types reported 0 `OFF_GRID` ([futures-run.md](../futures-run.md), "Tick grid") | #521, PR #523; #528, PR #567 |
| The holdout read refuses unless the committed score record passed pooled and A8, for the frozen commit, dataset manifest and six config sha256s | #525, PR #527 |
| The holdout gate scores the record again from its inputs and refuses on any difference | #529, PR #534 |
| The score records its Node version; the gate refuses another (`SCORE_NODE_MISMATCH`) | #537, PR #538 |
| The re-run cause line pins the first attempt's record (`RECORD_CHANGED`) | #524, PR #540 |
| The access log records the start of emission; a started attempt is final (`READ_SPENT`) | #541, PR #550 |
| The records store, its salted hashes and the store checks | #572, PR #576 |
| The calendar overlay is checked against its salted digest before any bar is read | #571, PR #578 |
| Every 1-minute bar that belongs to no session is dropped before the engine and counted, never given a trade date (second amendment) | #593, PR #594 |
| An all-flat walk-forward gets an all-flat doubled-cost record; the score reads a zero-trade cell as zero trades and zero return (third amendment) | #598, PR #602 |
| An all-flat cell names its dataset manifest from its own training trials, which must agree (third amendment) | #600, PR #604 |

**Runs, ids and caps.** Families and writers `fsd-<root>-<preset>` (for example `fsd-es-daily`), run ids
`fsd-<root>-<preset>-a2` and doubled-cost ids `fsd-<root>-<preset>-costs2x-a2` (the second amendment, item 7 above),
logs under `<records-dir>/fsd-logs/`; scoring `fsd-score-a2`; the holdout `fsd-holdout-a1`. Where
[futures-run.md](../futures-run.md), [eval-futures-score.md](../eval-futures-score.md) and
[futures-holdout.md](../futures-holdout.md) show `-a1` run or score ids, the T28 run uses `-a2`, and `-a3` for a
re-run. In futures-holdout.md the holdout command's score path `fsd-scores/fsd-score-a1/futures-score.json` is
`fsd-scores/fsd-score-a2/futures-score.json` for this test, and "`fsd-score-a1` (or its `-a2` re-run)" reads
"`fsd-score-a2` (or its `-a3` re-run)". The holdout attempt ids are not renamed: `fsd-holdout-a1`, and `fsd-holdout-a2`
for its one re-run. The one cell replayed under the third amendment (item 5 above) uses `-a3` in place of `-a2`
(`fsd-<root>-<preset>-a3`, `fsd-<root>-<preset>-costs2x-a3`, log `<root>-<preset>-a3.log`), and `-a4` for its one
re-run; the score passes its `-a3` folders. This document does not name that cell.
Caps, under `timeout --signal=TERM`: 24 h for each walk-forward and for each doubled-cost re-run (coordinator ruling of
2026-12-09 00:17 UTC); 4 h for the score, the holdout command and every other command. The holdout command keeps the 4 h
cap, unchanged. The reason is a projection from synthetic data with relaxed thresholds, measured once on one shared
host, an upper bound of work and not a measurement on real data (#570, PR #585; [futures-run.md](../futures-run.md),
"Timing the score and the holdout on a synthetic set"): the score takes about 59 minutes at 22 folds, and the holdout
about 67 minutes, the gate's recompute included. Score and holdout together take about 2.1 h, or about 2.4 h with `npm
run backtest:baselines`. All are under the 3 h target that #570 timed against (had score and holdout projected over it,
only the holdout command's cap would have been raised), so no cap is raised. Reaching a cap, a halt, a re-run and a hang
follow go/no-go section 4 ("Time caps", "Re-runs") and section 9 ("Running and watching the long command"), with the
coordinator's comment on #418 in place of #71: one `-a3` re-run of an `-a2` attempt, only for a cause outside the
strategy and the code. The holdout read has its own re-run rule (section 7 item 2).


**Running the cells** (coordinator rulings of 2026-12-08 20:57 UTC, under ruling 269, and on #529; the commands are in
[futures-run.md](../futures-run.md), "Running the six configs", and [futures-holdout.md](../futures-holdout.md)):

- **Serial.** One walk-forward at a time, never two at once, and no concurrency test. Each cell's doubled-cost re-run
  also runs alone. Read each command's exit code before starting the next.
- **The wrapper.** Every walk-forward and doubled-cost run starts as

  ```
  systemd-run --user --scope --collect -p MemoryMax=8G -p CPUWeight=20 nice -n 10 timeout --signal=TERM <cap> <command>
  ```

  with the cap above (24 h for a walk-forward and for its doubled-cost re-run). The caps are unchanged, and the grid
  is never trimmed to fit one.
- **A quiet window.** No cell runs from 07:50 to 08:15 UTC, when the host's scheduled forward-test jobs run. A cell
  that cannot finish by 07:50 UTC waits until 08:15 UTC to start. The longest single run is about 3.8 h on the
  synthetic timing below; schedule each start from that.
- **Free disk space** is checked before each cell, and before the score and the holdout read.
- **The records store.** `FUTURES_RECORDS_DIR=<records-dir>` is set for every walk-forward and every doubled-cost run:
  a walk-forward's `--records-dir` names where its records go but does not reach the calendar overlay check (section
  2), which reads the variable. The walk-forward folders, logs and `fsd-` trial lines are written only in the store.
  The holdout command checks the overlay against the store before the read.
- **The random-entry baselines** (third amendment, item 8; 2026-12-10 02:35 UTC). After a cell's walk-forward and its
  doubled-cost run, and before the score, run `npm run backtest:baselines -- <test run folder>` on every test run of
  that walk-forward (`<records-dir>/walkforward/<id>/runs/f<NN>-test-c<NN>`), one at a time, under the wrapper
  with the 4 h cap, with `FUTURES_RECORDS_DIR` set, `NODE_OPTIONS=--max-old-space-size=7000` (a heap under the 8G
  `MemoryMax`) and the log tee'd to `<records-dir>/fsd-logs/`. Read each exit
  code, check that the run folder now holds `baselines.json`, and stop on any failure. Commit the store and back it up
  after each cell's baselines. An all-flat walk-forward has no test run and gets none. This is a procedure step that
  the pre-registered A7 and B3 already require, not a new criterion.
- **After scoring**, a tarball of `walkforward/` and `fsd-logs/` and a sha256 list of every file in them go into the
  store, and a second copy of the tarball goes outside the run checkout into a folder of mode 0700 (never a git remote
  of the store). Their salted hashes are published with the others (section 7).
- **The backup** (ruling 297 (3), 2026-12-09 00:16 UTC; #580, PR #581). After every store commit, run
  `npm run eval:futures-records -- --records-dir <records-dir> --backup <backup-dir>`. It checks the store, writes a
  `git bundle` of it with its sha256 and reads the bundle back; a store over about 200 MB gets a reduced bundle of the
  small records and their salted digests. `<backup-dir>` is a private folder of mode 0700 outside this repository and
  outside the store, never a git remote of the store and never put in this repository. Commands and refusals:
  [futures-holdout.md](../futures-holdout.md), "Where the T28 records live".
- **The score and the holdout read run on the same host and the same Node** (`SCORE_NODE_MISMATCH` otherwise; #537).
- **Access-log counts** for `npm run eval:futures-log -- --expect-lines`: `n + 2` after a first attempt (its read line
  and its emission-begin line), `n + 3` after the re-run (cause, read and emission-begin lines), `n + 1` after a
  failure before emission began (the read line only). A kill between the emission-begin line and the emission marker
  leaves the attempt spent, by design: the begin line makes it final (`READ_SPENT`).
- **What the run is expected to cost, a projection from synthetic data, not a measurement on real data** (#570, PR #585;
  [futures-run.md](../futures-run.md), "Timing the score and the holdout on a synthetic set"). Every figure is from a
  seeded synthetic set with relaxed selection thresholds, so the folds trade, measured once on one shared host: an upper
  bound of work, not a prediction for real data. Measured on ES: the hourly walk-forward 3:50:09 and its doubled-cost
  re-run 0:07:50; the daily walk-forward 2:27:35 and its doubled-cost re-run 0:06:04. Projected, each with its
  doubled-cost re-run, as the ES time of the same timeframe scaled by the ratio of the cell's 3-fold walk-forward to
  ES's: NQ hourly about 3.7 h, GC hourly about 3.8 h, NQ daily about 2.7 h and GC daily about 2.7 h. The six
  walk-forwards and doubled-cost re-runs come to about 19.4 h serial, each run far under its 24 h cap. Real data will
  differ.

## 7. The holdout protocol

**Where the records live** (rulings 292 and 293, 2026-12-08; #572, PR #576). Databento's written answer of 2026-12-08
allows no external display of raw or derived data without a separate CME licence (#568), so every record derived from
the futures data lives outside this public repository, in a private records store: a local git repository with no
remote, mode 0700, outside this repository's working tree. It holds the access log, the holdout records and run folders,
the `fsd-` trial ledger lines, the walk-forwards and their doubled-cost runs, the logs, the score record, the calendar
overlay, the holdout sets file and the results report. This repository commits only `eval/futures-records.sha256`: the
store's HEAD commit and a salted sha256 of each record (the salt is a store file the public file never lists). Every
command finds the store through `--records-dir` or `FUTURES_RECORDS_DIR` and refuses without it; the holdout command and
the store check refuse a store that is not clean or does not match the published hashes. Design and refusal codes:
[futures-holdout.md](../futures-holdout.md), "Where the T28 records live". In public, only the verdict word (passed or
failed) appears, with no number (section 8).

1. **Order.** The six walk-forwards and their doubled-cost runs finish and the score runs, all into the store; the
   store is committed with the holdout sets file, and a PR publishes `eval/futures-records.sha256` and merges.
   **The holdout is read only if the pooled OOS result passes.** The holdout command enforces this from the committed
   score record (#525, #529). Otherwise the holdout stays unread and the fail sentence of section 8 is printed: no
   holdout figure could change a fail (section 8), so reading it would spend the year for nothing.
2. **One read, approval id `t28-futures-sd-holdout-2026-12-08`, and at most one re-run** (the coordinator's ruling of
   2026-12-08 on #441, under ruling 269; enforced by #441, #524 and #541). This document names that id; the freeze block
   repeats it. One invocation of the holdout command (`fsd-holdout-a1`) runs every cell that has a holdout set, once,
   at the run commit of section 10, over 2025-12-01 00:00 UTC to 2026-12-07 00:00 UTC, with warm-up bars from before
   the boundary. Only trades entered at or after the boundary count. The guard writes one line for the read to the
   hash-chained access log in the store (#443), and the command keeps a record of the attempt there. The re-run rule:
   - at most one re-run, with id `fsd-holdout-a2`, and a third read is always refused;
   - only when the first attempt exited before emission began: before its result file was written and before any
     trade, R or metric was printed or saved anywhere;
   - with the same frozen commit, code, dataset manifest sha256, config hashes, holdout sets file and score record;
   - its cause is logged first, as a line of its own in the access log that pins the first attempt's record by sha256
     (#524), and in the Decision-Log, before the re-run. The operator who ran the read records the cause. No one's
     approval opens a re-run: the command checks these conditions from the access log and the records, never from a
     flag. Before the re-run starts, the store commit holding the cause line is backed up and its salted hashes are
     published in a merged PR, so the public record shows the cause came first
     ([futures-holdout.md](../futures-holdout.md), "Running it");
   - any attempt that emitted a result is final, pass or fail. The access log records the start of emission (#541), so
     an attempt that began emitting is final whatever its files later say.

   A8 is unchanged.
3. **Holdout result, pooled** (go/no-go section 5 item 3, in USD): **consistent** when H1 mean R above 0, H2 the
   combined account's Sharpe ratio above 0, H3 its maximum drawdown at most 20%, H4 mean R above the random-entry
   median (primary model) and H5 no halt all hold; **too few trades to tell** with fewer than 30 pooled trades (checked
   first); **inconsistent** otherwise; **not run** when no cell has a holdout set or the run did not finish.
   Per-instrument figures are printed and decide nothing.
4. **No change afterwards** to any parameter, criterion or sentence, and **no read beyond item 2's**, under any id. A
   failed read is reported as it is, and the holdout is spent.
5. **After the read: the roll reference on holdout rolls, as evidence only** (coordinator ruling of 2026-12-08
   19:17 UTC; #555). The assumption of section 2, that each roll's settlement was public at the fixed time with the
   final settlement's price, cannot be checked on holdout rolls before they are read. After the read, the raw holdout
   `statistics` records of each holdout roll's two legs are compared (the time and price of the earliest record
   against the final one), and the result goes into the private results report as an addendum. Whatever it shows,
   the attempt is not re-run and the verdict does not change.

**Threat model** (coordinator ruling of 2026-12-08 17:04 UTC). The host operator is trusted. The controls (the
hash-chained access log, the records and their published hashes, the gate's recompute, the Node pin, the
emission-begin line) catch accidents, stale state and silent edits. They do not try to stop a deliberate forger with
write access to the host; the store's published salted hashes and their review do that. A reviewer finding that only
matters against such a forger is filed for after the freeze (#551) and is not a prerequisite unless the coordinator
rules so.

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

**Public and private copies** (rulings 292 and 293). The full report, with every figure, goes into the private records
store (section 7). The public results PR holds the same sentence with every number in it replaced by "kept privately",
and `eval/futures-records.sha256`.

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
- **Assumed dates and times.** GC's first notice day is the rule's date, secondary-sourced; a CME date read later that
  differs is reported as a limitation and changes nothing. The roll reference assumes each settlement was public at a
  fixed time (section 2), checked on research-window rolls only; holdout rolls are checked after the read (section 7
  item 5). A session close no CME document states is the private overlay's, taken from the data.
- **A settlement-based join.** The roll difference is taken at settlement time, not on the last minute before the
  roll, so whatever the two contracts' basis moved in between shows as a small step in the adjusted series at the
  join ([cme-continuous.md](../cme-continuous.md), "The roll reference").
- **Private figures.** Every figure derived from the data stays in the private records store. A reader of this
  repository sees the rules, the code, the salted hashes and the verdict word, not the figures; checking them needs
  the store, salt included.

## 10. Freeze

The freeze PR adds one block at the end of this section, between the two marker lines that
`src/backtest/futuresguard.js` (#423) parses, and changes nothing else in this document. Its lines:

- the approval id line in the guard's format, naming `t28-futures-sd-holdout-2026-12-08`;
- the frozen commit line in the guard's format: the master commit the freeze PR branches from;
- the freeze date (UTC);
- the merge commits of F1 to F8;
- the merge commits of the code controls in section 6's table, one line each with its PR: #548 (the same-bar stop),
  #523 (the tick grid), #527 (the gate), #534 (the recompute), #538 (the Node pin), #540 (the re-run cause line),
  #550 (the emission-begin line), #576 (the records store), #578 (the calendar overlay), #594 (the no-session
  drop, from the re-freeze on), and #602 (the all-flat doubled-cost record and score) and #604 (the all-flat cell's
  dataset), from the third freeze on;
- the sha256 of the dataset's top-level `manifest.json`, and its fetch window (2018-12-01 to 2026-12-07 00:00 UTC);
- the sha256 of each config under `backtests/futures-sd/`;
- the host (CPU model, vCPUs, memory, Node version).

Two commits are named, as in the go/no-go freeze. The **frozen commit** is the one the block records: the master
commit the freeze PR branches from. The **run commit** is the freeze PR's merge commit, which cannot be written into
its own block. Every `fsd-` run, the scoring and the holdout read use the run commit, with a clean tree. The freeze PR
changes only this document, so the code of the two commits is identical: the results PR shows that
`git diff <frozen commit> <run commit>` touches only this file, and the report records the run commit. The marker text
is not written anywhere in this document before the freeze, because the guard accepts exactly one pair.

**The re-freeze** (second amendment, section 6). The first block named frozen commit 9c75455; the first run attempt at
its run commit, afbaad6, stopped on an engine error before any statistic. The re-freeze PR replaces, in the one block,
the frozen commit (the master commit it branches from, which contains PR #594's merge) and the freeze date, and adds the
#594 code-control line. Every other line stays as it was: the approval id, the F1 to F8 and code-control commits, the
dataset manifest sha256 and fetch window, and the six config sha256s, each checked again. The run commit is then the
re-freeze PR's merge commit, and everything above about the two commits applies to it.

**The third freeze** (third amendment, section 6). The second block named frozen commit b312eca; the `-a2` run at its
run commit, 93c6cb6, stopped after one cell's walk-forward on the pipeline gap of section 6, before any score. The
third-freeze PR replaces, in the one block, the frozen commit (the master commit it branches from, which contains the
merges of PRs #594, #602 and #604) and the freeze date, and adds the #602 and #604 code-control lines. Every other
line stays as it was, each checked again, as for the re-freeze above. The run commit is then the third-freeze PR's
merge commit, and everything above about the two commits applies to it.

<!-- futures-freeze:start -->
- Futures-read approval id: `t28-futures-sd-holdout-2026-12-08`
- Futures frozen commit: `758091ff85168272bdbcd19770dde791610baf56`
- Freeze date (UTC): 2026-12-10
- F1 #421, the `ota` score mode, PR #434: `0d1703bb3c2e71a0f1c4d52e38955418be18ff87`
- F1 #439, `otaTimeMaxBars` in the run config and parameter hash (done by #445), PR #455:
  `83698090d268abddb16c55431a9c39e1de64d412`
- F2 #422, confirmation entry and stacked-zone choice, PR #438: `e5fa42ab71042b2592dad2caddd44315b88386c7`
- F2 #445, follow-ups of #422 (P7 wording and start-up check), PR #455: `83698090d268abddb16c55431a9c39e1de64d412`
- F3 #423, data fetch and converter, PR #429: `8d85ec51dab6734e7afd30f21be5d8823a57aa6b`
- F3 #423, the read guard (`loadFuturesBars`), PR #433: `a9583c15c1b64a98f81620a328bb815794941052`
- F3 #442, every futures read path through the guard, PR #451: `730cbc0c339a4ebdcf082d0635f7b76f92a736f4`
- F3 #443, the guard's access log and strict bounds, PR #452: `61c0997a65cb510abfda19198aee84bd20f7043f`
- F4 #424 part b, continuous series, held-contract fills, roll costs and fees, PR #446:
  `7aa5c8cf3f81fb1bbf4bddfa6ddd2d5a1c2ac7a2`
- F4 #424 part c, gap and first-hour setups, PR #449: `2b7edfab47a9cb8ffdde7ec5353364970247c375`
- F4 #458, a run over CME data in USD, PR #472: `3fb5cb373ce3ec5ffe88f7157959500a4981cffe`
- F4 #458, a walk-forward over CME data in USD, PR #474: `dab41f88b51269378a3d67123d66b83696bd3804`
- F4 #458, gap and first-hour setups in a futures run, PR #479: `bd83757f444ec64d07add79f9f77d110cbcc61b6`
- F5 #436, per-contract fees in the broker, PR #446: `7aa5c8cf3f81fb1bbf4bddfa6ddd2d5a1c2ac7a2`
- F6 #440, futures scoring, PR #471: `06296d28e2f9127a4c89a4e469c68baea411d5c1`
- F6 #465, trade-date daily points for the scoring, PR #487: `fdee6884c326784da682293b5cfe87483a55cff0`
- F6 #466, random-entry baselines on CME data, PR #488: `de9beda065508221a2a6e161fa9bbebbb996ed57`
- F6 #493, the baselines checked against the run's broker, PR #501: `d3ea9e0c3e89566d0b3571f7ee3e780c515ae23e`
- F6 #473, doubled-cost re-runs, PR #492: `8c3b083096f1893a10bff87696e680440751d0e1`
- F7 #441, the holdout command, PR #517: `40bd22cbe1698b2158efb9aba6bb22ac6f4d72a9`
- F7 #572, the record of the read in the private records store, PR #576: `08408e1b5323d1fcf21a2569d252408fa0da148a`
- F8 #440, the six configs under `backtests/futures-sd/`, PR #485: `068fa074faa419bd6ca055f77f5d12eba13172c0`
- Code control, the same-bar stop, #197, PR #548: `4e944402bab2fd4394f26cec8f1490643e9620b5`
- Code control, the tick grid, #521, PR #523: `89763afeb03485b103e9b2bcee9a9464ec732dd3`
- Code control, the gate, #525, PR #527: `99fd4ada684da10fdeef43e570428fafb4bfa04b`
- Code control, the recompute, #529, PR #534: `8be8349b5b63c2608663395d47f0d902b2f318d4`
- Code control, the Node pin, #537, PR #538: `7be8487b47eb1c2bf7872adf5fd87e5d427987e2`
- Code control, the re-run cause line, #524, PR #540: `bb65b6e9ea58b2bd1243c49130b621fb4840a51c`
- Code control, the emission-begin line, #541, PR #550: `81124c5a6cca85031e49e52f6b5a5b68923e9be8`
- Code control, the records store, #572, PR #576: `08408e1b5323d1fcf21a2569d252408fa0da148a`
- Code control, the calendar overlay, #571, PR #578: `ce65453e1e71af17a49e540fb54714fcb2989797`
- Code control, the no-session drop, #593, PR #594: `27dafc56c7ff47c5ca21573a3023bebada02147e`
- Code control, the all-flat doubled-cost record and score, #598, PR #602: `b2c510e8a443bf6ab29ea4a8e75db91942db564f`
- Code control, the all-flat cell's dataset, #600, PR #604: `f3f20d6c2df3cb396b1becb5a4cb4c3f6141d19e`
- Dataset manifest.json sha256 `0d1d18c9659897927c177f6603991b3c088004b10e029ac8981f4166a164ec98`
- Dataset fetch window: 2018-12-01 to 2026-12-07 00:00 UTC (`--to` exclusive)
- Config `backtests/futures-sd/fsd-es-daily.walkforward.json` sha256 `cf17ea0797776c0f21303f3cdc238b1891e9a9c6ccdf1afbf49ef91a73c6297f`
- Config `backtests/futures-sd/fsd-es-hourly.walkforward.json` sha256 `6df44dac50173966583c27c86ae2db3eda157fe7628acd83bcbe8abba1a105bb`
- Config `backtests/futures-sd/fsd-nq-daily.walkforward.json` sha256 `fe24dba1428c9f9244ef5a327ccbe42e889fa14863f7ae85e09ea23fba77d101`
- Config `backtests/futures-sd/fsd-nq-hourly.walkforward.json` sha256 `0f5ecafb2934b05b7985c4287eb1c0800a4457d74075e8d63ae5f3a24de8189b`
- Config `backtests/futures-sd/fsd-gc-daily.walkforward.json` sha256 `57ddffc7b5b7a0c0907f3928cc4fa4bd001d77083cbc2b5dc9f33744865f25f8`
- Config `backtests/futures-sd/fsd-gc-hourly.walkforward.json` sha256 `4df63db48d72775acf38c5387e20d41dc9c676793e1f4dfceda9c0bf7445d1c8`
- Host: AMD EPYC 9354P 32-Core Processor, x86-64, 8 vCPUs, 31 GiB of memory, Node v22.23.4
<!-- futures-freeze:end -->
