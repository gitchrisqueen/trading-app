# OTA Core Strategy rules, mapped to the engine (T28a, issue #419)

Part of #418. This is a spec, not code. It turns the published Online Trading Academy (OTA) Core Strategy into
numbered rules a unit test can check, and maps each rule to what the engine does today. Issues #421 (the `ota` score
mode), #422 (confirmation entry and stacked zones) and #424 (futures sessions and setups) build against it. Issue #420
(pre-registration) fixes the open parameters in section 7.

Nothing here is a claim of edge. Every statement that a rule raises the odds is the source's claim, untested. This is
research for backtests only, not trading advice.

## 0. Sources and how they are cited

Every source is paraphrased; nothing is copied. The S2 and S3 URLs were checked on 2026-12-08 (each returned HTTP 200).
S1 is cited by title, author and year only, with no link.

| Tag | Document | Public copy | Status |
|---|---|---|---|
| S1 | "5 years of Sam Seiden supply and demand teaching"; author Sam Seiden (class notes and first-person articles whose author says he teaches at OTA, pages 60 and 93), compiler not named; undated, its newest dated item from 2010. The scoring sheet is on its pages 2 to 5 | none cited | Third-party compilation; no authorised public copy found. Page numbers are PDF pages |
| S2 | OTA "Supply and Demand Levels User Guide" (the Grid) | https://myotaenlightstorage.blob.core.windows.net/pub/SupplyDemandLevelsUserGuide.pdf | Hosted on an OTA storage URL; its last page (page 6) carries a 2016 OTA copyright line |
| S3 | OTA "Core Strategy Course" curriculum, day by day | https://www.sharekhan.com/MediaGalary/docs/CoreStrategyCourse-201805051400238399966.pdf | Hosted on sharekhan.com; each page's footer carries a 2018 OTA copyright line. Topics only, no rules |
| W | `wiki/TradingStrategyDoc.md` (cited by heading) and its spec `wiki/TradingStrategyDoc_text_only.md` (cited as "spec section N") | this repo | The repo's own strategy document |
| SM | `docs/research/futures-session-model.md` (PR 413), cited by section | this repo | Design only |

S3 confirms the course's structure: odds enhancers score a setup; a decision matrix uses curve, zone, location and
trend; there are three entry types (limit, zone, confirmation) (S3 pages 1 and 2). It gives no numbers. The numbers
come from S1, S2 and W. A rule with none of these behind it is marked **assumption**.

Engine code is cited as `file:line` at `origin/master` commit `bbdad02`.

Conventions. "Buy" rules are written for a demand zone; a supply zone is the mirror (swap above and below, high and
low, floor and ceiling). `proximal` is the zone line nearer to price, `distal` the farther one. `R` is the distance from
entry to stop. Function names in "testable as" lines are suggestions; the checks are what matters.

## 1. Odds enhancers, points and the score-to-action map

S1 pages 2 to 4 give a six-enhancer sheet with a maximum of 10. The `ota` score mode (#421) uses it. The engine's four
enhancers (spec section 9) stay as they are under `threshold` and `seiden`.

1.1 **Strength of the move, 0 to 2.** It measures how fast price left the zone (S1 page 2; S1 page 166). The source
gives no number. The measure is the engine's: leg-out range over ATR(14) at the last base candle
(`src/engine/oddsenhancers.js:170-174`, spec section 9). At or above 1.5 scores 2, at or above 1.0 scores 1, else 0
(**assumption**: the thresholds are the engine's research defaults, `src/engine/params.js:101-102`).
Testable as: `strengthPoints({strengthAtr: 1.5}) === 2`, `strengthPoints({strengthAtr: 1.49}) === 1`,
`strengthPoints({strengthAtr: 1.0}) === 1`, `strengthPoints({strengthAtr: 0.99}) === 0`.

1.2 **Profit margin (reward to risk), 0 to 2.** It measures room to the nearest opposing fresh zone, in units of R
(S1 pages 2 and 3; S1 page 166). Reward is the distance from the planned entry to that zone's proximal line, as
`nearestOpposingReward` computes it (`src/engine/oddsenhancers.js:204-213`). Risk is entry to the buffered stop (rule
6.1). 3R or more scores 2 (S1 page 166). At least 2R and under 3R scores 1 (**assumption**, open parameter P4). Under
2R, or no opposing fresh zone ahead, scores 0.
Testable as: reward 30, risk 10 gives 2; reward 29.9, risk 10 gives 1; reward 20, risk 10 gives 1; reward 19.9,
risk 10 gives 0; reward `null` gives 0.

1.3 **Big picture, 0 to 2.** It measures whether the trade sits on the right side of the higher-timeframe picture
(S1 page 3; S1 page 166). One point for curve location: a buy scores 1 when the HTF curve is Low, a sell when it is
High; Equilibrium and Unknown score 0. One point for trend: a buy scores 1 when the ITF trend is Up, a sell when it is
Down; Sideways and Unknown score 0. The split into two 1-point parts is an **assumption** (S1 gives only the extremes:
with the big trend scores 2, against it near big-picture support scores 0 or 1).
Testable as: buy with curve `LOW` and trend `UP` gives 2; buy with `LOW` and `SIDEWAYS` gives 1; buy with `EQUAL` and
`UP` gives 1; sell with `HIGH` and `DOWN` gives 2; sell with `EQUAL` and `UP` gives 0.

1.4 **Retracements (freshness), 0 to 2.** It measures how many times price came back to the zone before the visit
being traded (S1 page 3). No earlier visit scores 2, one earlier visit 1, two or more 0. A visit is the engine's
(spec section 5, `src/engine/freshness.js:309-314`). **The visit being traded is not counted**: for a limit entry it is
the visit that fills it; for a confirmation entry it is the visit that contains the confirming bar (rule 2.4).
Testable as: a zone with 0 completed visits before the traded one scores 2, with 1 scores 1, with 2 or 3 scores 0;
a confirmation entry on the first return to a fresh zone scores 2, not 1.

1.5 **Time at the level, 0 to 1.** It measures how few candles the base has; fewer means a larger imbalance (S1 page
4; S1 page 367). S1 warns against one fixed count and gives 3 to 6 candles as a rule of thumb (S1 page 8); W gives 3
or fewer as Best and 4 to 6 as Good (W, "Odds Enhancers"). A base of 6 or fewer candles scores 1, more scores 0 (open
parameter P3).
Testable as: `timePoints(1) === 1`, `timePoints(6) === 1`, `timePoints(7) === 0`.

1.6 **Arrival, 0 to 1.** It measures how price came back: a sharp return with no new opposing zone on the way scores
1; a stair-step return that builds opposing zones scores 0 (S1 page 4; S1 page 103). Rule (**assumption**, open
parameter P6): a buy scores 1 when no new supply zone was detected on the same timeframe whose base lies after the
entry zone's last leg-out candle and before the bar that reaches the proximal line; else 0.
Testable as: a fixture where price falls back to demand with no supply zone formed after the leg-out gives 1; the same
fixture with one supply zone formed between the leg-out and the return gives 0.

1.7 **Total.** The six points add up to an integer from 0 to 10 (S1 page 2: maximum 10).
Testable as: maximum inputs give 10; minimum inputs give 0; every total is an integer.

1.8 **Score to action** (S1 page 4; S1 pages 166 and 167). 9 or 10: limit entry. 8: confirmation entry. 7 or less: no
trade. The source line for 7 reads two ways (a 7, or "less than 7"); this spec reads 7 as no trade (open parameter
P2).
Testable as: `otaDecide(10).entryMode === 'limit'`, `otaDecide(9).entryMode === 'limit'`,
`otaDecide(8).entryMode === 'confirmation'`, `otaDecide(7).accepted === false`, `otaDecide(0).accepted === false`.

1.9 **The 3:1 rule is separate.** A setup must also pass rule 6.2. The `ota` mode requires `exitRules: 'spec'` and
refuses `exitPlan: 'plan2'` at start-up (rule 6.2, open parameter P21). The engine exempts Plan #2 from the 3:1
minimum (`src/engine/exits.js:380-381`), and the legacy exit rules use a different check
(`src/engine/strategyengine.js:409`). With P21, every traded `ota` setup scores 2 on rule 1.2, so the other five
enhancers decide the action.
Testable as: a setup scoring 9 (1 point on rule 1.2 at 2.9R, full points on the other five) with a reward-to-risk of
2.9 is a limit entry by rule 1.8 and is not traded, with reason `RR was too low`.

1.10 **Not scored.** Time of day (S1 pages 4 and 5) is a futures rule (section 5). "Levels on top of levels" (S1 page
367) drives zone choice (section 3), not points. W's other three enhancer types have no definition (W, "Odds
Enhancers").
Testable as: two setups that differ only in time of day, or only in whether the zone is stacked, get the same total.

**Compared with the engine's modes** (spec section 9; `docs/go-no-go/preregistration.md:94` cites it):

| | `threshold` (default) | `seiden` | `ota` (this spec) |
|---|---|---|---|
| Enhancers | freshness 3/1.5/0, strength 2, time 2, profit zone 3/1.5/0 (`oddsenhancers.js:247-255`) | same four | the six of rules 1.1 to 1.6 |
| Map | 8 or more: limit (`oddsenhancers.js:277-285`) | 9 or more: limit; 8 to under 9: confirmation; else none (`oddsenhancers.js:281-282`, `params.js:133-135`) | rule 1.8 |
| Freshness at a confirmation | counts the visit in progress, so 1.5 at best | same, so the confirmation tier is almost unreachable (spec section 9) | rule 1.4: the traded visit is not counted |

## 2. Entry types

The course teaches three entries: limit, zone and confirmation (S3 page 2; W, "Entry Types"). Zone entry has no
trigger price in any source and stays out (spec section 10). Timing in a backtest: the engine decides at the close of
an LTF bar; an order placed then is eligible from the next 1-minute bar, never the bar it was placed on
(`docs/backtest-simbroker.md`, "Timing"; `src/backtest/simbroker.js:495-496`).

2.1 **Limit entry.** At the close of decision bar t, a buy limit rests at the proximal line (plus `entryOffsetTicks`,
default 0, `src/engine/exits.js:291-294`) before price reaches it (W, "Entry Types"; S1 page 167: all orders go in
before the trade). Stop per rule 6.1, target per rule 6.3.
Testable as: decision at the close of LTF bar t; a 1-minute bar inside bar t that traded through the line does not
fill it; the first later 1-minute bar with `low <= limit` fills it at the limit price.

2.2 **Limit not sent once reached.** If price at the decision is at or through the proximal line, no limit is sent
(`src/engine/exits.js:572-576`, issue #179).
Testable as: buy decision with price equal to the proximal line sends no order.

2.3 **Confirmation entry: the zone is entered.** After the zone's first leg-out candle, an LTF bar reaches the zone:
its low is at or below the proximal line (S1 page 7: let price into the level; W, "Entry Types").
Testable as: no bar after the leg-out with `low <= proximal` means no confirmation signal.

2.4 **Confirmation entry: the confirming bar.** Bar c is the first LTF bar that closes above the proximal line while
either its own low is at or below the proximal line or the bar before it closed inside the zone
(`src/engine/exits.js:616-622`). Only bar c counts, and only while it is the last closed bar
(`src/engine/exits.js:592-608`).
Testable as: bars `[low 99 close 99.5, close 101]` with proximal 100 and distal 98 confirm on the second bar; a later
bar never confirms the same visit.

2.5 **Confirmation entry: order and fill.** At the close of bar c, a market buy is placed. It fills at the open of the
next 1-minute bar (SimBroker market rule, `docs/backtest-simbroker.md`, "Orders"). Stop per rule 6.1 from the distal
line. The engine's slip check stays: no order when price is more than `confirmationMaxSlipR` (0.25 R) worse than the
close of c, or within `minStopDistanceTicks` of the stop (spec section 12 item 38, `src/engine/params.js:189`).
Testable as: confirming 15-minute bar closing at 10:15 gives a fill at the open of the 10:15 1-minute bar, not at
the 15-minute close.

2.6 **Confirmation entry: cancel on a break.** An LTF close below the distal line before bar c ends the setup: no order
(S1 page 7: price through the level cancels the entry; `src/engine/exits.js:597-599`).
Testable as: bars `[close 97.9, close 101]` with distal 98 give no confirmation.

2.7 **Which entry is used.** Under `ota`, rule 1.8 picks limit or confirmation per setup, as `entryParams` does for
`seiden` today (`src/engine/oddsenhancers.js:313-318`). A confirmation entry needs `exitRules: 'spec'`: the engine
refuses it otherwise with reason `Confirmation entry needs exitRules spec` (`src/engine/strategyengine.js:414-416`).
P21 makes `ota` require it.
Testable as: with `scoreMode: 'ota'` and `exitRules: 'spec'`, a score of 8 gives `entryMode: 'confirmation'` on the
intent whatever the global `entryMode` says; `scoreMode: 'ota'` with `exitRules: 'legacy'` is refused at start-up.

## 3. Zone choice when zones stack or overlap

Source: two same-type levels on top of each other raise the odds; enter at the outer level, or scale in, with the stop
beyond the outer level; never put the whole position at the inner level with the stop between the two (S1 pages
321 to 323; S1 page 367). W gives no rule; the spec defaults to the zone nearest price (spec section 12 item 14).

3.1 **Candidates.** Valid (not invalidated) zones of the cell's type on the cell's timeframe (LTF, `matrix.js:56`)
whose proximal line is below price (demand) or above price (supply).
Testable as: a demand zone whose proximal line is at or above price is not a candidate.

3.2 **Nearest.** The candidate whose proximal line is closest to price. A tie goes to the newer zone.
Testable as: demand zones with proximal lines at 95 (older) and 97 (newer), price 100, select 97; with both at 97,
select the newer. The tie rule only picks the zone that starts the stack: two zones with the same proximal line
overlap, so rule 3.3 stacks them and rule 3.4 trades the outer one (the farther distal line), which may be the older.

3.3 **Stack.** A farther same-type zone joins the stack when it overlaps the stack's outer zone or its proximal line is
within `stackGap` of that zone's distal line (open parameter P7). For demand the gap is the outer zone's distal line
minus B's proximal line; a gap of 0 or less is an overlap, so zones with the same proximal line stack. `stackGap` is
P7 times the height of the stack's current outer zone, so it is recomputed as the stack grows. Repeat outward until no
zone joins.
Testable as (demand A: proximal 97, distal 96; `stackGap` = 0.5 x A's height = 0.5; each case turns on one clause):
gap clause, B (proximal 95.8, distal 94.8) is 0.2 below A's distal line, so it stacks; gap too wide, B (proximal
95.4, distal 94.4) is 0.6 below, so it does not; overlap clause, B (proximal 96.2, distal 95) overlaps A, so it
stacks.

3.4 **Entry and stop on a stack.** The limit or the confirmation uses the outermost zone of the stack: its proximal
line is the entry, its distal line sets the stop (open parameter P8). The stop never sits between two stacked zones.
Testable as: for A with the gap-clause B of 3.3, the buy limit is at 95.8 and the stop is below 94.8.

3.5 **Scoring a stack.** The enhancers score the outermost zone (the one the order rests at), and the profit margin is
measured from its entry.
Testable as: the intent's freshness, strength and time equal those of zone B, not zone A.

3.6 **No stack.** With one candidate, the result is rule 3.2's zone. No candidate means no trade for that cell.
Testable as: an empty candidate list yields no intent.

## 4. Curve (HTF) and trend (ITF) per preset

W lists three timeframes per trader type: Daily, 60 and 15 minutes for the daily income trader; 60, 15 and 5 for the
hourly one (W, "Charting" and "Multiple Time Frames"). S1 reads the big picture on the daily chart for intraday trades
(S1 page 3). S2 places daily-income futures levels on 2 to 20 minute charts (S2 page 2).

| Preset | HTF: curve and big picture | ITF: trend | LTF: zones and entries | Engine |
|---|---|---|---|---|
| `daily` | trade-date daily bar (SM section 2) | 60 min | 15 min | `src/engine/market.js:31` |
| `hourly` | 60 min | 15 min | 5 min | `src/engine/market.js:32` |

4.1 **Curve.** Read on HTF zones: the range between the nearest fresh supply and demand proximal lines, cut in thirds
(spec section 6, `src/engine/curve.js:204`).
Testable as: the existing curve tests, run with futures daily bars built by trade date.

4.2 **Trend.** Read on ITF pivots, two of each side (spec section 7, `src/engine/trend.js:155`).
Testable as: the existing trend tests, unchanged.

4.3 **Gate.** The decision matrix (spec section 8, `src/engine/matrix.js:31-53`) decides buy, sell or wait before any
score. Big picture (rule 1.3) reads the same curve and trend values.
Testable as: curve `HIGH` with trend `DOWN` allows a sell of LTF supply and scores big picture 2; curve `LOW` with
trend `UP` gives no sell intent.

4.4 **The futures daily bar.** Under `daily`, the HTF bar is one CME trade date, 17:00 CT to 16:00 CT, never a UTC day
(SM sections 2 and 3).
Testable as: a fixture with 1-minute bars from 17:00 CT Sunday to 16:00 CT Monday builds one Monday daily bar.

## 5. Futures setups: opening gap and first hour

S1 says the open holds the day's largest imbalance, gap entries are often the best of the day, and the first hour
matters most (S1 pages 4, 5, 60 to 62 and 142). It ranks gaps by trend: a gap up into supply in a downtrend is the
highest-odds short; a gap down into demand in an uptrend is the highest-odds long; the same gaps against the trend are
lower odds (S1 pages 104, 105 and 110). These rules apply to ES and NQ. Times are US Central (CT), converted with the
session calendar, never a fixed UTC offset (SM section 5).

5.1 **Trade date.** The session ending at 16:00 CT on date D is trade date D (SM section 2).
Testable as: a bar at 18:00 CT Sunday belongs to Monday's trade date.

5.2 **RTH.** For ES and NQ, 08:30 to 15:00 CT (SM section 1; a convention CME does not define; **to verify** per SM).
GC has no verified RTH, so the gap setups are off for GC (open parameter P14).
Testable as: for GC, no gap setup is ever produced.

5.3 **Reference prices.** Prior close: the close of the last 1-minute bar ending at or before 15:00 CT on the previous
trade date with an RTH (an early close uses its own last bar). Open: the open of the first 1-minute bar at or after
08:30 CT on date D (open parameter P11).
Testable as: with bars at 14:58 and 14:59 CT, the prior close is the 14:59 bar's close; with no 08:30 bar, the open
is the 08:31 bar's open. A trade date whose first RTH bar starts after 08:35 CT has no gap setup (coordinator ruling
2026-12-08, open parameter P23; a bar at 08:35 exactly counts).

5.4 **Gap.** `gap = open - priorClose`. A gap up needs `gap >= 0.25 x ATR(14)` of the HTF daily bars at the prior
session's close; a gap down the mirror (open parameter P12, **assumption**).
Testable as: ATR 40, gap 10 is a gap up; gap 9.99 is no gap; gap -10 is a gap down.

5.5 **Gap into a zone (fade).** A gap up whose open lies inside a valid LTF supply zone (`proximal <= open <= distal`)
is a sell candidate; a gap down into demand is the mirror. The matrix must allow the side (rule 4.3), and the ITF
trend must not be against it: a sell needs Down or Sideways, a buy Up or Sideways (open parameter P13). Strong Down and Strong Up count as Down
and Up (coordinator ruling 2026-12-08).
Testable as: gap up into supply with trend `DOWN` and an allowing matrix cell gives a candidate; with trend `UP` it
gives none.

5.6 **Gap order.** A candidate that also scores at least 8 under `ota` (rule 1.8) places a market order after the
08:30 CT 1-minute bar closes; it fills at the 08:31 bar's open. Stop per rule 6.1, 3:1 check per rule 6.2 from that
open. It is checked once per trade date, never later in the day. If a limit for the same zone pair already rests, the
gap setup does nothing (spec section 12 item 45). The gap order is a market order at any score of 8 or more: it
overrides the limit or confirmation choice of rules 1.8 and 2.7, because price is already inside the zone at the
open (open parameter P22).
Testable as: the fill time is 08:31 CT; a trade date whose first bar is at 08:36 CT or later has no gap candidate, and one at 08:35 CT does; a resting limit on the same
zone pair suppresses the market order; gap candidates scoring 8 and 10 both give a market order, not a confirmation
or a limit.

5.7 **First hour.** A trade whose entry fills at or after 08:30 and before 09:30 CT on its trade date is a first-hour
trade. Every trade records `firstHour` (true or false). By default it changes nothing else (open parameter P15).
Testable as: fills at 08:30, 09:29 and 09:30 CT record true, true and false.

5.8 **Not in T28.** The "professional gap" (join a gap that runs against the prior move, on a pullback to its origin,
S1 page 138) needs a "prior move" the sources do not define. It is off (open parameter P16).
Testable as: no setup with a gap-origin entry exists in the `ota` mode.

## 6. Stops, 3:1 and risk

6.1 **Stop beyond the distal line.** Stops go beyond the distal line, not on it (S2 page 4, step 4; S1 page 17). A buy
stop is `distal - max(2 ticks, 0.1 x ATR(14))`, rounded down to the tick; a sell stop is the mirror, rounded up
(`src/engine/exits.js:261-280`; rounding direction SM section 4). The tick comes from the contract's definition record
(SM section 4, "Tick check").
Testable as: distal 100, tick 0.25, ATR 4 gives a buy stop of 99.50; ATR 20 gives 98.00.

6.2 **3:1 minimum.** The room from entry to the nearest opposing fresh zone's proximal line must be at least 3R, else no
trade (S1 pages 9 and 25; S2 page 4, step 5; W, "The Exit"; `src/engine/exits.js:373-383`). The engine exempts Plan #2
(2R target) and asks only room for its own target (`src/engine/exits.js:366-368`, `380-381`). The `ota` mode removes
that exemption by refusing `exitPlan: 'plan2'` at start-up (P21), so every `ota` trade needs 3R of room.
Testable as: entry 100, stop 99, opposing supply at 103 passes; at 102.99 it fails; `scoreMode: 'ota'` with
`exitPlan: 'plan2'` is refused at start-up, and with `plan1` or `zone_target` it starts.

6.3 **Target before the opposing zone.** The target sits at or before the opposing zone; when the chart offers more
than 3R, the target is still 3R (S2 pages 4 and 5). Plan #1 (3R) does this (`src/engine/params.js:175`).
Testable as: entry 100, stop 99, opposing supply at 105 gives a target of 103.

6.4 **1% risk, 2% cap.** The loss at the stop, costs included, is at most 1% of equity (S1 page 148 uses 1%); never
above 2% (W, "Position Sizing"). Contracts are `floor(equity x 0.01 / (ticksAtRisk x tickValue + costs per
contract))`; zero contracts means no trade (`src/engine/sizing.js:195`, tick form for linear contracts; the
per-contract commission is new work, SM section 6).
Testable as: equity 100,000 USD, risk 8 ticks, tick value 12.50, costs 5 per contract gives `floor(1000 / 105) = 9`;
equity 1,000 gives 0 and no trade; `riskPct` 0.021 is refused at start-up (`src/engine/sizing.js:23`).

## 7. Open parameters (for #420 to fix)

| # | Parameter | Default | Reason |
|---|---|---|---|
| P1 | `otaLimitMinScore` | 9 | S1 page 4: 9 or 10 is a limit entry |
| P2 | `otaConfirmMinScore` | 8 (7 is no trade) | S1 page 4 reads two ways at 7; 8 is the sheet's confirmation line and the conservative choice |
| P3 | Time point: most base candles for 1 point | 6 | S1 page 8 gives 3 to 6; W's Good band ends at 6. Alternative 3 (W's Best) |
| P4 | Profit margin: R for 1 point | 2.0 | No source; mirrors W's Good band (image17 in spec section 9). Inert while rule 6.2 is on |
| P5 | Big picture: curve and trend timeframes | HTF curve, ITF trend | The preset roles of section 4; no new detector |
| P6 | Arrival rule | no new opposing zone | S1 page 103's stair-step return; an ATR-speed rule is the alternative |
| P7 | `stackGap` | 0.5 x the height of the stack's current outer zone (`otaStackGapFraction`) | No source number; a gap under half a zone reads as "on top of" |
| P8 | Stack entry | outermost zone | S1 page 323; scale-in is not modelled |
| P9 | Confirmation order | market, next 1-minute open | Spec section 12 item 22 and today's engine; S1 page 7 accepts any fixed rule |
| P10 | `confirmationMaxSlipR` | 0.25 | Today's default (`src/engine/params.js:189`) |
| P11 | Gap reference | prior RTH close to RTH open | S1 measures gaps from the prior close; Globex trades overnight, so only RTH prices show a gap |
| P12 | Minimum gap | 0.25 x daily ATR(14) | No source number; same scale as the trend's equal tolerance |
| P13 | Gap trend filter | not against the ITF trend; STRONGUP and STRONGDOWN count as Up and Down | S1 pages 104, 105, 110: against-trend gaps are lower odds. Fixed by coordinator ruling 2026-12-08 |
| P14 | GC RTH open | none (gap setups off for GC) | SM section 1 has no verified GC RTH |
| P15 | `firstHourMode` | `record` | `bonus` breaks the 10-point map; `filter` cuts trade count |
| P16 | Professional gap | off | No source definition of "prior move" |
| P17 | `riskPct` | 0.01 | S1 page 148; today's default (`src/engine/params.js:145`) |
| P18 | Stop buffer | max(2 ticks, 0.1 x ATR) | Today's default (`src/engine/params.js:193-194`); no source number |
| P19 | `minRewardRiskRatio` | 3 | S1 page 9; S2 page 4 |
| P20 | ES and NQ RTH | 08:30 to 15:00 CT | SM section 1 (the cash session); to verify on CME's pages. Futures RTH is also quoted to 15:15 CT, which moves the prior close of rule 5.3 |
| P21 | `ota` exit rules | requires `exitRules: 'spec'`; refuses `exitPlan: 'plan2'` | The source's 3:1 minimum has no Plan #2 exception; a confirmation needs the spec exit rules (`strategyengine.js:414-416`) |
| P22 | Gap entry type | market at the next open, any score of 8 or more | Price is already in the zone at the open, so a limit at the proximal line or a confirmation would not be the gap trade |
| P23 | Late open | no gap setup when the first RTH bar starts after 08:35 CT | Rule 5.6 expects the 08:31 fill. Fixed by coordinator ruling 2026-12-08; P13 is fixed the same day |

## 8. What the engine does differently today

| Rule | Engine today (`bbdad02`) | Change needed | Issue |
|---|---|---|---|
| 1.1 to 1.7 six enhancers | Four enhancers, freshness 3/1.5/0, time 0 to 2, profit zone 3/1.5/0 (`oddsenhancers.js:247-255`) | New `ota` mode scoring the six | #421 |
| 1.4 traded visit not counted | Visit in progress counts, so a confirmation scores freshness 1.5 at best (spec section 9) | Count completed visits only under `ota` | #421 |
| 1.8 map 9 / 8 / 7 | `seiden` applies 9 / 8 to the four-enhancer total (`oddsenhancers.js:281-282`) | `ota` map on the six-enhancer total | #421 |
| 2.4 to 2.7 confirmation | Exists (`exits.js:592-622`), only under `exitRules: 'spec'` (`strategyengine.js:414-416`); under `seiden` its tier is almost unreachable | Reachable from `ota`, which requires the spec exit rules (P21); fill-timing tests | #422 |
| 6.2 3:1 for every plan | Plan #2 is exempt (`exits.js:380-381`) | `ota` refuses Plan #2 (P21) | #421 |
| 3.1 to 3.5 zone choice | Newest zone per cell (`strategyengine.js:395`, `zones.js:648-660`) | Nearest, then stack outward, under `ota` only | #422 |
| 4.4 trade-date daily bar | UTC buckets with a fixed offset (SM section 3) | Trade-date `1D` bucket | #424 |
| 5.1 to 5.7 gaps, first hour | None | Session calendar, reference prices, gap and first-hour flags | #424 |
| 6.4 per-contract costs | Fees as a fraction of notional (SM section 6) | Per-contract commission in the risk | #424 |
