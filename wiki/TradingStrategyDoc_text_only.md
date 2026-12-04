# Supply and Demand Trading Strategy (Text-Only Spec)

Purpose: an implementation-ready, text-only spec of the strategy in `wiki/TradingStrategyDoc.md`.

This version replaces an earlier one that invented a score and default timeframes. It follows the 35 diagrams in `wiki/images/` first, then the markdown text of `wiki/TradingStrategyDoc.md`. The rulebook `wiki/StrategyRulesFromDiagrams.md` transcribes every diagram rule, with image ids.

Source tags used below:

- `imageN` is the diagram `wiki/images/imageN.png`.
- `md` is the text of `wiki/TradingStrategyDoc.md`, with no diagram behind it.
- `decision Dn` is a decision in the strategy alignment plan: D1 market, D2 exits, D3 timeframes.
- `research default` is a guess the source does not give. It is untested.

Nothing here is a claim of edge. Every statement about probability or profit is a claim from the source material. It is untested. See section 14.

---

## 1. Terms

- **Supply (S), Demand (D):** price areas where supply and demand are out of balance (image19).
- **Bullish / Bearish:** bias toward higher / lower prices (md).
- **SET:** Stop, Entry, Target. Every trade needs all three (md).
- **Risk:** `abs(entry - stop)`. **Reward:** `abs(target - entry)` (md).
- **Reward-to-risk (R:R):** `reward / risk`. Example from md: 2.00 / 0.50 = 4, a "4R" trade.
- **Fill:** the entry price is met and the trade is live. **Execution:** a Buy, Sell, Short or Cover order completes. **Slippage:** quoted price at send time minus the price at which the order executes (image34).
- **Proximal line:** closest to current price. **Distal line:** farthest from current price (image15).

---

## 2. Market and timeframes

**Market:** BTC-PERPETUAL on Deribit, for zones and for orders (decision D1).

Three timeframes are the minimum (md):

- **HTF** (higher) assesses the curve.
- **ITF** (intermediate) assesses the trend.
- **LTF** (lower) finds the zone and sets the trade.
- **RTF** (refining, optional) refines the proximal and distal lines. No preset defines one. It is off.

Timeframe presets (md). The mapping to HTF, ITF and LTF follows the order listed.

| Preset | HTF | ITF | LTF | Note |
|---|---|---|---|---|
| **Daily trader (default, decision D3)** | Daily | 60 min | 15 min | |
| Hourly trader | 60 min | 15 min | 5 min | Planned as the robustness set if the daily set has too few trades |
| Weekly trader | Weekly | Daily | 240 min or 60 min | md says "240 / 60". Spec default is 240 min |
| Monthly trader | Monthly | Weekly | Daily | |

Deribit's history endpoint has no 4h resolution. Build 240-minute bars from smaller bars.

Engine parameters (task T25): `market` is `instrument` (default `BTC-PERPETUAL`), `timeframe_preset` is `timeframePreset` (`daily`, `hourly`, `weekly`, `monthly`, or a custom triple) and `weekly_ltf_minutes` is `weeklyLtfMinutes`. The preset names are unchanged. Weekly and Monthly bars are built from Deribit's daily bars (issue #155): a week opens on Monday at 08:00 UTC and a month on the 1st at 08:00 UTC, Deribit's daily open. `monthly` starts live and in a backtest; `weekly` starts in a backtest, and live only with `weekly_ltf_minutes = 60`, because Deribit has no 240-minute resolution.

---

## 3. Candles

- **Body** = `abs(open - close)`. The md writes `open - close`. The absolute value is a spec choice.
- **Range** = `high - low`.
- **Boring candle:** `body <= 0.50 * range` (md). Supply and demand are in balance. Institutions may be accumulating orders.
- **Exciting candle:** `body > 0.50 * range` (md). The largest imbalance is at the origin of a series of exciting candles.
- A candle with `range == 0` is boring. The source does not say. See section 12.

The core strategy uses levels made of boring candles followed by a series of exciting candles (md).

---

## 4. Zone shape

Every zone has three parts, left to right (image2):

1. **Leg-in:** exciting candles before the base. A rally or a drop.
2. **Base:** boring candles. This is where the unfilled orders are.
3. **Leg-out:** "explosive" exciting candles after the base.

Two core setups (image32, image13):

| Setup | Pattern | Zone | Action |
|---|---|---|---|
| DBR | Drop, Base, Rally | Demand | Buy |
| RBD | Rally, Base, Drop | Supply | Sell |

The zone type is fixed when the zone is found, from the leg-out: a rally out is demand, a drop out is supply (image2). It does not change if price later breaks the zone: a broken zone is removed (section 5.1), never re-typed. RBR and DBD continuation patterns are not in any image. They are off (parameter `allowContinuation`, research default). With it on, the leg-out still sets the type.

The base is one or more boring candles. A single boring candle between a leg-in and a leg-out is a base (research default: the source gives no minimum; image31 draws bases of 2 to 9 candles).

### 4.1 How to find a zone (image25 for demand, image8 for supply)

1. Start at current price.
2. Look down and left without cutting through candles. For supply, look up and left. Stop at the origin of a very strong rally (supply: drop).
3. Draw the proximal and distal lines from that origin, using the boring and exciting technique. Extend them forward.

### 4.2 How to draw it (images 4, 26, 11), right to left

1. Draw a vertical line on the first exciting candle at the beginning of the leg-out (image4).
2. Draw a second vertical line on the last exciting candle at the end of the leg-in (image26).
3. Place the proximal and distal lines. Erase the vertical lines (image11).

Everything between the two vertical lines is the DBR or RBD.

### 4.3 Line placement (image1, demand; supply is the mirror)

| Line | Demand | Supply |
|---|---|---|
| Proximal | Top of the highest candle body in the base | Bottom of the lowest candle body in the base |
| Distal | Lowest wick of the Drop-Base-Rally | Highest wick of the Rally-Base-Drop |

Image1 gives the demand rule only. The supply rule is its mirror. Image32 and image19 show it by example.

The md says the proximal line "can be drawn in 3 areas". Image1 allows one. This spec follows image1: the parameter `proximalMode` has one value, `base_body`. The md gives no rule for choosing among its three areas, so no other value is defined.

The distal span has two readings: the whole structure (image1 wording) or the base plus the first leg-out candle. The default is the second one. It is a parameter (`distal_span`). The whole-structure reading takes the candles between the two vertical lines of section 4.2, from the last leg-in candle through the first leg-out candle (image11: "everything between the two vertical lines is the DBR or RBD"). See section 12.

### 4.4 Zone height

The zone is the region between the two lines. The zone height is the risk reference in the profit-zone diagram (image17).

---

## 5. Freshness (image29)

- A **fresh** zone is one price has not returned to since it formed (image29, "Fresh Level"). The words "touched" and "pierced" are not on any diagram: what counts as a return is the research default below.
- Score: Best = 3 for a fresh zone. Good = 1.5 after a 1st retracement. Poor = 0 after a 2nd retracement (image29). "A 2nd retracement or more" is an extension: the image shows only the 1st and 2nd (research default).

Default touch rule (research default, medium confidence; how the engine applies it is task T20):

- Counting starts after the leg-out ends, not after the base.
- A retracement (one visit) is a run of consecutive bars that overlap the zone between its proximal and distal lines, by wick or by body (`freshness_touch`, default wick). A line touched exactly counts. Several consecutive bars inside the zone are one visit. Price must leave the zone completely before a new visit can start. A gap over the zone is not a visit.
- A visit in progress at the newest bar counts as a visit.
- The visit that fills a limit entry is the retracement being traded: the bracket keeps the freshness score it was queued with. After the fill the zone has one visit, so a signal evaluated afterwards scores 1.5.
- Zone pairs (issue #193, research default, section 12 item 45). A bracket's score, freshness included, must still meet the minimum when its entry would be placed and while it rests, so a bracket whose entry zone was visited after it was queued, by a visit that did not fill it, leaves the queue or has its resting entry cancelled. A zone pair (the entry zone, the target zone and the direction) has at most one bracket queued or on the exchange: a newer decision replaces the queued one, and a resting entry is kept. A zone pair that was traded may be traded again when a later decision, scored with the freshness after the earlier fill, still meets the minimum.

A zone is "fresh" for curve purposes only when it has zero retracements (`fresh_max_visits = 0`). The source does not say whether a 1.5-score zone is fresh. See section 12. Trade selection does not require a fresh entry zone: the freshness enhancer scores it.

Source claim, untested: the fresher the level, the higher the probability that price turns (image29).

### 5.1 Zone invalidation

The source gives no invalidation rule. Default (research default, low confidence): drop the zone after a close more than 50% into the zone, or after any close beyond the distal line.

How the engine applies it (task T19, research defaults, untested):

- Only closes after the first leg-out candle count. Depth is measured from the proximal line toward the distal line, as a share of the zone height. A close exactly at `invalidate_depth` keeps the zone ("more than"). A wick beyond the distal line does not drop it.
- A dropped zone is removed. It is never re-typed and never traded. The engine keeps the last `invalidatedZoneHistory` (50) dropped zones per timeframe for the log and the trade log.
- Bars: the engine keeps every bar from the first leg-in bar of the oldest zone it still holds. A dropped zone holds no bars, so its bars may then be evicted. Invalidation is the only zone expiry rule: a zone that is never invalidated is kept, with its bars, for as long as the engine runs. A time-based expiry is not in the source. See section 12.

---

## 6. Curve (image14), read on the HTF

Steps, going right to left:

1. Find the nearest fresh supply zone above price.
2. Find the nearest fresh demand zone below price.
3. Take the range between the two proximal lines. That is supply proximal (the lower line of the supply zone) down to demand proximal (the upper line of the demand zone).
4. Split it into three equal thirds. Top third is **High in the Curve**. Middle third is **Equilibrium**. Bottom third is **Low in the Curve**.

Edge cases (spec defaults, see section 12). None of these is in a diagram. They are research defaults, untested:

- Price above the supply proximal line counts as High. Price below the demand proximal line counts as Low (reasoned from image14).
- A price exactly on a third boundary counts as Equilibrium.
- A price exactly on the supply proximal line counts as High, and exactly on the demand proximal line as Low.
- A price inside a supply zone counts as High, and inside a demand zone as Low only while the zone is fresh. Since T20 a bar inside a zone is a visit, so a zone price is inside is not fresh and drops out of the curve. Price above a supply proximal line, or below a demand proximal line, is reached by a gap over a fresh zone.
- If no fresh supply or no fresh demand exists, the curve is unknown and the action is Wait. The engine does not fall back to a zone that is not fresh.
- If the two proximal lines do not leave a positive range (the zones overlap or sit the wrong way round), the curve is unknown.
- "Nearest" is the zone whose proximal line is closest to price. A zone above price (or holding it) is preferred for supply, and a zone below price (or holding it) for demand. Only when there is none does the curve use a zone that price has already moved past (it stayed fresh because price gapped over it). A tie goes to the newer zone.
- A zone is supply when price left it downward and demand when price left it upward (the first exciting bar after its base). The engine types zones by their position to price until zone type is fixed at detection, and a zone that price gapped past would flip. A base with no leg-out yet keeps the type the engine gave it.

"Lower Probability Trading Offered in this area" is printed under Equilibrium (image33). It is a source claim and untested.

---

## 7. Trend (images 35, 7, 10), read on the ITF

Basic approach: use pivot highs and pivot lows (image35).

- **Uptrend:** Higher Lows. Higher Highs are optional.
- **Downtrend:** Lower Highs. Lower Lows are optional.
- **Sideways:** relatively equal highs and lows.

Steps, right to left (image7, image10):

1. Start at current price.
2. Follow the candles. Identify 2 pivot highs and 2 pivot lows.
3. Classify.

Spec defaults (research default, low confidence):

- A pivot needs 2 bars on each side (`pivot_len = 2`), whatever the timeframe preset. The swing in progress is not counted.
- A pivot high is strictly higher than the bars on its left and not lower than the bars on its right, so a flat top is one pivot, its first bar. A pivot low is the mirror.
- "Equal" means within `0.25 * ATR(14)`. ATR is the simple mean of the true range of the last 14 bars (the source does not say which smoothing). "Within" includes exactly on the tolerance.
- Higher lows with highs not falling beyond tolerance is Up. Lower highs with lows not rising beyond tolerance is Down. Everything else is Sideways: higher lows with lower highs, lower lows with higher highs, lower lows with level highs, higher highs with level lows, and both sides level.
- With fewer than 2 pivot highs or 2 pivot lows the trend is unknown, and the action is Wait. The source does not say whether the engine keeps the previous trend; it does not.
- There is no separate strong up or strong down trend.

Anticipatory trend analysis is not in the source material. It is not part of this spec.

---

## 8. Decision matrix (image5)

The matrix combines the zone type (on the LTF), the trend (ITF) and the curve location (HTF). It is an exact table, not a score. There are 18 cells.

| Curve | Supply, Downtrend | Supply, Sideways | Supply, Uptrend | Demand, Downtrend | Demand, Sideways | Demand, Uptrend |
|---|---|---|---|---|---|---|
| High in the Curve | Sell | Sell | Sell | Wait | Wait | Wait |
| Equilibrium | Sell | Sell | Wait | Wait | Buy | Buy |
| Low in the Curve | Wait | Wait | Wait | Buy | Buy | Buy |

Reading it:

- High in the Curve: only sell supply.
- Low in the Curve: only buy demand.
- Equilibrium: sell supply unless the trend is up. Buy demand unless the trend is down.
- Wait means no trade.

Store the matrix as a data table in code. Do not rebuild it from a rule.

The flowcharts (images 27, 16, 33) add text such as "Look to SELL in Big Picture Supply Zone" for High with Uptrend, "Look to BUY in Big Picture Demand Zone" for Low with Downtrend, and "Wait for Pullback to smaller timeframe" in other cells. They have no Sideways branch. Neither the matrix nor the flowcharts say which timeframe "Big Picture" is, and the matrix does not say which zone timeframe each cell uses. This spec uses the LTF zone for every cell, a research default, untested. Before it, the engine read the ITF zone in High with Uptrend and in Low with Downtrend (the two cells the flowcharts call "Big Picture"). Those are the two cells whose timeframe is open. See section 12.

The flowcharts' "wait for pullback" trigger is not modelled: the engine queues its limit order at the zone. An unknown curve or an unknown trend is Wait in every cell. The source has no such cell; this is a research default. The engine never throws for it.

---

## 9. Odds enhancers (images 29, 24, 31, 17)

The odds enhancers score the quality of a setup. The score filters trades that the matrix allows. It does not choose the action.

| Enhancer | Question | Best | Good | Poor | Source |
|---|---|---|---|---|---|
| Freshness | Has price returned to the zone? | 3 | 1.5 | 0 | image29 |
| Strength | How did price leave the zone? | 2 | 1 | 0 | image24 |
| Time | How long did price spend at the zone? | 2 | 1 | 0 | image31 |
| Profit zone | How far is the opposing fresh zone? | 3 | 1.5 | 0 | image17 |

Maximum score is 3 + 2 + 2 + 3 = 10. Freshness, strength and time are scored on the entry zone (LTF), the zone the trade enters, never the opposing (target) zone. Profit zone is scored per trade. Strength and time are measured once, when the zone is detected, and kept on the zone (section 12 items 41 and 42).

**Strength.** Image24 shows candle pictures and no numbers. The md gives degrees: Best is 60 degrees or higher, Good is 45 to 60, Poor is below 45. An angle depends on chart scale, so code cannot use it. Default (research default, medium confidence): leg-out range of at least 1.5 x ATR(14) scores 2. At least 1.0 x ATR scores 1. Below that scores 0. The leg-out range is the highest high minus the lowest low of the leg-out candles that move away from the zone, and the ATR is read at the zone's last base candle (section 12 items 41 and 42).

**Time.** Count the base candles. 3 or fewer scores 2. 4 to 6 scores 1. More than 6 scores 0 (md). Image31 draws 2 to 3, about 5 and about 9 candles.

**Profit zone.** Risk is 1. Reward is measured in units of risk. 3 or more scores 3. At least 2 scores 1.5. Below 2 scores 0 (image17). Image17 prints "at most 2" for Poor, so exactly 2 sits in both Good and Poor. This spec scores exactly 2 as Good. Reward is measured from entry to the opposing fresh zone's proximal line (spec default, see section 12), the nearest one ahead of the entry in the trade's direction. Risk is the distance from the entry to the trade plan's stop, whatever the stop is (with its buffer, section 11.2). The entry is the limit entry. Image17 draws the risk as the zone height, which is the same only when the stop sits on the distal line; the buffered stop makes the risk larger and the score lower. The nearest zone is searched on the timeframe of the entry zone, and a zone scored 1.5 is not fresh (item 9). These are research defaults, untested, and so is the strength mapping from the md's angles to ATR multiples: no mapping is claimed. With no opposing fresh zone ahead, the score is 0 (section 12 item 43).

The md names five enhancer types: Level Structure, Curve Location, Key Conditions, Asset-Class Specific and All Asset Classes. Only the four above have diagrams. The other three are not defined anywhere in the source. They are not implemented.

**Minimum score.** The md says you choose the minimum. It gives no number. Default is 8 (research default, medium confidence). Option `score_mode = "seiden"`: 9 or more takes a limit entry, 8 takes a confirmation entry, 7 or less is skipped. That option comes from a six-factor sheet, so its thresholds do not map exactly onto the four-factor maximum of 10. Both are untested. The seiden numbers come from a six-factor sheet that is not among the diagrams. The scores 7.5 and 8.5 occur (freshness and the profit zone score 1.5) and the sheet gives whole numbers only: this spec reads a score of 8 or more and under 9 as a confirmation entry and a score under 8 as skipped (section 12 item 44). The engine records the decision (limit, confirmation or skip) on each trade intent, and in this mode the score chooses the entry mode of each setup in place of `entry_mode` (section 10). Open question: a confirmation entry needs price to return to the zone, and the return is a visit that lowers the freshness score to 1.5, so at the confirming candle the four enhancers can reach 8.5 but never exactly 8; with these four enhancers the confirmation tier is almost unreachable.

Source claim, untested: strength, time and profit zone each raise the odds that price turns. The source gives no data.

---

## 10. Entry types (image21, md)

| Entry | Advantages | Disadvantages |
|---|---|---|
| Limit #1 | Highest probability of meeting entry. Set-and-forget on most platforms | Higher risk than Zone Entry. Lower reward than Zone Entry. Greatest unknown, so more chance of stopping out |
| Zone #2 | Lowest risk of the three. Greatest reward of the three. Probability of meeting entry higher than #3 | Lower probability of meeting entry. Not automated on most platforms |
| Confirmation #3 | Risk same as Limit. Reward same as Limit. Less chance of stopping out | Lowest probability of meeting entry. Not automated on most platforms |

All comparisons are the source's claims. They are untested.

Mechanics (md):

- **Limit, short:** a sell limit before price reaches the proximal line. A buy stop just above the distal line.
- **Limit, long:** a buy limit before price reaches the proximal line. A sell stop just below the distal line.
- **Zone:** a limit or market order when price is anywhere inside the zone. The source gives no trigger price. Not implemented.
- **Confirmation:** price rallies into supply, reverses and crosses below the proximal line, then sell short. Price drops into demand, reverses and crosses above the proximal line, then buy.

Defaults (research default, medium confidence): `entry_mode = "limit"`, with the limit at the proximal line. Confirmation mode enters after an LTF close back across the proximal line.

A limit entry that is not yet sent is missed once price has reached the line (issue #179). The bot queues a trade and sends the limit on a later pass. If price is then at the limit price or past it toward the stop (on the proximal line, inside the zone, on the stop or beyond it), nothing is sent and the trade leaves the queue. "Before price reaches the proximal line" no longer holds, and a line touched exactly counts as reached (section 5). The trade is not kept for a later pass: the visit in progress is the retracement a resting limit would have traded, and a later placement would carry the freshness score from before that visit. It is not a finished trade either: a later signal for the same zones, scored again, may be queued. An order sent from inside the zone would be a zone entry, which is not implemented. The engine before this rule sent a stop-market order at the limit price instead. That behaviour is kept only under `exit_rules = "legacy"`, for backtest comparison.

---

## 11. Orders, exits and sizing

### 11.1 Order types (images 22, 12, 18, 23, 9, 6)

| Order | Use | Note from the source |
|---|---|---|
| Market | Enter or exit now | Immediate. Slippage risk |
| Limit | Planned entries and targets | No slippage. May fill partly or not at all |
| Stop Market | Stop loss | You will get out. Possible slippage |
| Stop Limit | Confirmation entries or breakouts | Dangerous as a protective stop. May not fill. **Never use a stop-limit as a protective stop** (image23, image9) |

Standing rule (md): Limit orders for entry, Limit orders for target, Stop Market orders for losses.

The md heading "Market Order - used as our stop loss" conflicts with image22. This spec uses a Stop Market order for the stop.

A bracket order sets entry, stop and target at once (md). The buy bracket (image6): Sell Limit target above price, Buy Market or Limit entry at or below price, Sell Stop Market stop below price. The sell bracket is the mirror.

Plan decision, not from the images: stop and target are placed after the entry fills, and both are reduce-only. This stops a target that fills first from opening a position in the other direction. If the stop cannot be placed after the fill (rejected, timed out, or the process stopped), the default is to close the position at market and raise an alert. A filled entry is never left without a stop (section 12, item 30).

### 11.2 Stop and target

- Plan the target and the stop before entry (md).
- Stop: beyond the distal line by a buffer of `max(2 ticks, 0.1 x ATR(14))` (research default, low confidence). The source says only that the initial stop sits under the nearest demand zone (image20). The tick size is $0.50.
- Target: at least 3:1 reward to risk (md).
- Exit before the opposing zone, where competitive buying or selling begins (md). "Just before" has no number.
- Move the stop only toward profit (md).

### 11.3 Preset plans (md, decision D2)

Both plans are settings. A third setting sets the target at the opposing zone.

| Setting | Move stop to breakeven at | Take profit at | Source claim (untested) |
|---|---|---|---|
| Plan #1 | 2R | 3R | Lower risk. May reduce the chance of hitting the target. Can lead to higher profits |
| Plan #2 | 1R | 2R | Reduces risk quickly. Higher winning percentage |
| Opposing zone | none | opposing zone | none |

The default is chosen from out-of-sample results (decision D2). Until then it is Plan #1, provisionally. Plan #2's 2R target is below the 3:1 minimum above. This is a conflict inside the md. See section 12.

### 11.4 Technical trail stop (image20, long side)

Trail types in image3: points or percentage, moving averages, and supply and demand (the technical trail). Image3 labels points and moving averages "Higher Winning Percentage" and the supply and demand trail "Higher Profits". Both labels are untested.

1. After entry, place the initial stop under the nearest demand zone.
2. Each time a supply zone is violated, move the stop under a newly formed demand zone.

The short side is the mirror. It is not drawn. The trail is off by default (`trail_mode = "off"`). Point, percent and moving-average values are not in the source, so only the technical trail is specified.

### 11.5 Position sizing: the 2% rule (md)

- Risk at most 2% of the account per trade. Less is fine. Never more.
- Position size = risk amount / risk per unit.

Tick form:

```
risk_amount   = account * risk_pct
risk_ticks    = abs(entry - stop) / tick_size
risk_per_unit = risk_ticks * tick_value        (tick_value = tick_size * contract multiplier)
units         = floor(risk_amount / risk_per_unit)
```

Round down to the instrument's size step. Never round up.

Deribit inverse-contract form. BTC-PERPETUAL is quoted in USD and settled in BTC, so risk is measured in BTC:

```
risk_BTC   = equity_BTC * risk_pct
USD amount = risk_BTC / abs(1/entry - 1/stop)
```

Check with synthetic numbers: equity 1 BTC, risk_pct 1%, entry 60000, stop 59400. Then `risk_BTC = 0.01` and `abs(1/60000 - 1/59400)` is about 1.6835e-7. The USD amount is 0.01 / 1.6835e-7, about 59,400. Round that down to the contract step.

Stop distance sets the size. Do not cap risk at the tick size, and do not add a leverage multiplier to the size.

Default `risk_pct` is 1% (research default, low confidence). The plan tests 0.5% to 1%. The cap is 2% (md).

### 11.6 Risk management (not in the source)

The md's "Risk Management" heading is empty. The engine's own limits (a daily loss limit, a drawdown stop, maximum open positions and total open risk, a loss-streak pause, engine-health limits), the kill switch and the live-trading gate are implementation choices, not strategy rules from the source. They are described in [docs/risk-limits.md](../docs/risk-limits.md). Their defaults are research defaults, untested.

---

## 12. Not specified by the source

Each item below is not precise enough to code. The default is a spec choice. It is untested.

| # | Gap | Default chosen |
|---|---|---|
| 1 | Doji or zero-range candle | Boring |
| 2 | Minimum number of exciting candles in a leg-in or leg-out | 1 each |
| 3 | Whether one boring candle ends a leg-out run | Yes. The run ends at the first boring candle |
| 4 | Maximum number of base candles | No cap. The time enhancer scores a base over 6 candles as 0 |
| 5 | "Very strong" or "explosive" leg-out | Scored by the strength enhancer. No separate threshold |
| 6 | Which candle is "current price" | Last closed LTF bar close |
| 7 | Distal span: whole structure or base plus first leg-out candle | Base extreme wick plus the first leg-out candle. The whole-structure reading (image1 wording) is the option `distal_span = "entire_structure"`: the last leg-in candle through the first leg-out candle (image11) |
| 8 | Freshness: wick or close, depth, what is one retracement | Any wick inside the zone. Consecutive bars are one visit |
| 9 | Is a 1.5-score zone "fresh" for the curve | No. Fresh means zero retracements (research default) |
| 10 | When a zone stops being valid | See section 5.1 |
| 11 | Curve with no fresh zone on one side, price outside the range, price on a boundary | Section 6 |
| 12 | Pivot length, "equal" tolerance, mixed trend cases | Section 7 |
| 13 | Zone timeframe in the matrix (image5) versus the flowcharts ("Big Picture" or "smaller timeframe") | LTF zone for every cell. Open: the flowcharts' "Big Picture" zone in High with Uptrend and Low with Downtrend may mean a higher timeframe |
| 14 | Several zones qualify at once | The nearest to price |
| 15 | Profit-zone reward endpoint | Opposing fresh zone's proximal line, measured from the planned entry. Research default, untested |
| 16 | Profit zone at exactly 2R | Good (1.5) |
| 17 | Strength angles | ATR multiples. See section 9 |
| 18 | Minimum odds-enhancer score | 8 |
| 19 | Stop buffer ("just beyond distal") | `max(2 ticks, 0.1 x ATR(14))` |
| 20 | Entry buffer ("before price reaches the proximal line") | Limit at the proximal line. A queued limit not yet sent when price reaches that line (on it, inside the zone or beyond) is missed: not sent, removed from the queue (section 10) |
| 21 | Plan #2 target (2R) versus the 3:1 minimum | `min_reward_risk = 3.0` applies to Plan #1 and the opposing-zone target. Plan #2 is an explicit exception |
| 22 | Confirmation entry: reversal definition and order type | LTF close back across the proximal line. Market order on that bar's close |
| 23 | Zone entry trigger | Not implemented. No order is sent from inside the zone in limit mode (section 10) |
| 24 | Weekly preset LTF: 240 min or 60 min | 240 min |
| 25 | Missed entry: price moves toward the target without filling | Cancel at 1/3 of the way to the target (the current code uses 2/3). A limit not yet sent is also missed once price reaches the proximal line (section 10) |
| 26 | Breakeven price (fees) | Entry price. A fee offset is not specified |
| 27 | Key Conditions, Asset-Class Specific and All Asset Classes enhancers | Not implemented |
| 28 | Technical trail: "violated" on a close or a touch, which demand zone is "newly formed" | Close beyond the zone. The nearest fresh zone below price |
| 29 | Short-side trail | Mirror of the long side |
| 30 | The stop cannot be placed after the entry fills | Close the position at market and raise an alert. Behaviour on a lost connection is not specified here |
| 31 | How the curve types a zone as supply or demand, and which zone is "nearest" | By the leg-out direction, nearest proximal line, section 6 |
| 32 | Pivot ties (a flat top) and the trend with fewer than 2 pivots of a side | A flat top is one pivot. Fewer than 2 pivots of a side is unknown, which is Wait. Section 7 |
| 33 | ATR smoothing (simple or Wilder) | Simple mean of the true range over `atr_period` bars |
| 34 | An unknown curve or trend in the decision table | Wait, never an error |
| 35 | Minimum number of base candles | 1. A single boring candle is a base |
| 36 | How long a zone, and the bars behind it, are kept | Until it is invalidated (section 5.1). No time-based expiry |
| 37 | How close to the current price a moved stop may be | At least `min_stop_distance_ticks` (2) from price, on the losing side. A move that would put the stop closer, on price or past it waits for a later poll. The source does not say |
| 38 | Confirmation entry: which close counts, and for how long | The first LTF close back across the proximal line after the leg-out, after price reached the proximal line or closed inside the zone. Only while it is the last closed bar; a close beyond the distal line before it ends the zone. The market order goes out on the next pass or never: not if another trade is open, a later bar has closed, or price is by then within `min_stop_distance_ticks` of the stop, more than `confirmation_max_slip_r` worse than the confirming close, or past the missed-entry line |
| 39 | Reward-to-risk with a plan target | The room to the opposing zone over the risk with the buffer. Plan #1 and the opposing-zone target need `min_reward_risk`, or the plan's take-profit level if higher. Plan #2 needs its 2R (item 21) |
| 40 | Technical trail: which violations count, and a violated zone that the zone detection has already removed | Only a zone's first close beyond its distal line after the entry fills; a zone broken before the fill does not count. A removed zone is read from the invalidated-zone record |
| 41 | Strength: which part of the leg-out is measured, and what a reversal does | The exciting candles from the first leg-out candle, cut at the first candle that closes against the first one. Highest high minus lowest low. Price returning toward the zone is not moving away. Research default, untested (image24 shows no reversal) |
| 42 | Strength: which ATR | ATR(`atr_period`) read at the zone's last base candle, over that candle and the ones before it: a value known before the leg-out starts. Measured once when the zone is detected and kept on the zone |
| 43 | Profit zone with no opposing fresh zone ahead of the entry (none exists, or the only one has been revisited) | Scores 0. The conservative reading: image17 shows a reward in units of risk, not unlimited room. Open question for the spec owner |
| 44 | Seiden mode with a score between its whole-number steps (7.5, 8.5) | 8 or more and under 9 is a confirmation entry, under 8 is skipped. Open question: the six-factor sheet gives whole numbers only |
| 45 | How often one zone pair (entry zone, target zone, direction) may be traded, and which score a queued or resting bracket carries | One bracket per zone pair queued or on the exchange; a newer decision replaces the queued one and a resting limit is kept. Before the entry is placed and while it rests, the score is read again with the freshness of now (a visit in progress is left out for a resting entry, because it may be the one that fills it); under the minimum, the bracket is dropped or its entry cancelled. A pair may trade again when a later decision, scored with the freshness after the earlier fill, meets the minimum. Section 5. Research default, untested (issue #193) |

---

## 13. Parameters

Confidence is taken from the alignment plan, section 5, where the plan lists the item. "Stated" means the source gives the value. "Decision" means a plan decision. Other rows are spec defaults. They are marked low.

| Name | Default | Allowed values | Confidence | Source |
|---|---|---|---|---|
| `market` | BTC-PERPETUAL | any Deribit instrument | decision D1 | decision D1 |
| `timeframe_preset` | daily (Daily / 60 min / 15 min) | hourly, daily, weekly, monthly | decision D3 | md, decision D3 |
| `weekly_ltf_minutes` | 240 | 240, 60 | low | md |
| `boring_body_max_ratio` | 0.50 | 0 to 1 | stated | md |
| `atr_period` | 14 | integer, 1 or more | medium | research default |
| `min_legin_candles` | 1 | integer, 1 or more | low | research default |
| `min_legout_candles` | 1 | integer, 1 or more | low | research default |
| `allowContinuation` | false | true, false | low | research default (RBR/DBD are in no image) |
| `distal_span` | base plus first leg-out candle | base_plus_first_legout, entire_structure | medium | image1, research default |
| `proximal_mode` | base_body | base_body | stated | image1 |
| `freshness_touch` | wick | wick, body | medium | image29 (retracements drawn at the zone line), research default (engine parameter `freshnessTouch`) |
| `fresh_max_visits` | 0 | integer, 0 or more | low | research default (engine parameter `freshMaxVisits`) |
| `freshness_rules` | spec | spec, legacy | decision | `legacy` is the engine's count before T20. It is for backtest comparison only, and a live start-up refuses it (engine parameter `freshnessRules`) |
| `invalidate_depth` | 0.50 of zone height (close), or any close beyond distal | 0 to 1 | low | research default |
| `strength_best_atr` | 1.5 | number, above `strength_good_atr` | medium | research default (image24 has no numbers; md gives degrees) |
| `strength_good_atr` | 1.0 | number, above 0 | medium | research default |
| `time_best_max_base` | 3 | integer | stated | md |
| `time_good_max_base` | 6 | integer | stated | md |
| `profit_best_r` | 3.0 | number | stated | image17 |
| `profit_good_r` | 2.0 (exactly 2 is Good) | number | reasoned | image17 |
| `scoring_rules` | spec | spec, legacy | decision | `legacy` is the engine's scoring before T21 (opposing zone scored, strength as an angle, one HTF profit zone, minimum 7). It is for backtest comparison only, and a live start-up refuses it (engine parameter `scoringRules`) |
| `score_mode` | threshold | threshold, seiden | medium | research default (engine parameter `scoreMode`) |
| `seiden_limit_min_score`, `seiden_confirm_min_score` | 9, 8 | numbers, limit above confirm | low | research default, from a six-factor sheet (engine parameters `seidenLimitMinScore`, `seidenConfirmMinScore`) |
| `min_score` | 8 | 0 to 10 | medium | research default (md gives no number) |
| `pivot_len` | 2 bars each side | integer, 1 or more | low | image7, research default |
| `equal_tolerance_atr` | 0.25 | number, 0 or more | low | research default |
| `curve_outside_range` | above supply proximal is High, below demand proximal is Low | fixed | reasoned | image14 |
| `context_rules` | spec | spec, legacy | decision | `legacy` is the engine's behaviour before this spec was implemented. It is for backtest comparison only, and a live start-up refuses it |
| `atr_smoothing` | simple | simple | low | research default |
| `entry_mode` | limit at proximal | limit, confirmation | medium | image21, md |
| `stop_buffer_ticks` | 2 | integer, 0 or more | low | research default |
| `stop_buffer_atr` | 0.1 | number, 0 or more | low | research default |
| `tick_size` | 0.5 (USD) | instrument value | stated by plan | decision D1 |
| `exit_plan` | plan1 | plan1, plan2, opposing_zone | decision D2 | md. The engine names `opposing_zone` `zone_target` (parameter `exitPlan`) |
| `breakeven_at_r` | 2.0 (Plan #1), 1.0 (Plan #2) | number | stated | md |
| `take_profit_at_r` | 3.0 (Plan #1), 2.0 (Plan #2) | number | stated | md |
| `min_reward_risk` | 3.0 | number, 1 or more | stated | md |
| `trail_mode` | off | off, technical | low | image20 |
| `missed_entry_fraction` | 0.333 (1/3 of the way to target) | above 0, up to 1 | low | research default (the code before T23 used 2/3) |
| `min_stop_distance_ticks` | 2 | number, 0 or more | low | research default (item 37) |
| `confirmation_max_slip_r` | 0.25 | number, 0 or more | low | research default (item 38) |
| `entry_offset_ticks` | 0 | number, 0 or more | low | research default (item 20) |
| `exit_rules` | spec | spec, legacy | decision | `legacy` is the engine's entry and exit behaviour before T23, the stop-market entry sent from inside the zone before #179, and the queue keyed by bracket prices before #193 (item 45). It is for backtest comparison only, and a live start-up refuses it |
| `risk_pct` | 0.01 | 0 to 0.02 | low | md caps it at 2%. The default is a research default |
| `max_leverage` | 3 | number above 0 | low | implementation guard, not in the source: notional over equity never above this; a larger size is cut to it (engine parameter `maxLeverage`) |
| `include_costs_in_risk` | on | on, off | low | implementation choice, not in the source: the loss at the stop includes the taker fee on the stop fill and the stop slippage (engine parameter `includeCostsInRisk`) |

All tunables are tuned on training folds only. Record how many parameter sets were tried.

---

## 14. Evidence and limitations

- **No backtest exists yet.** There is no win rate, expectancy or comparison against a baseline. Every claim in this file that a setup, an enhancer, an entry type or an exit plan gives higher probability or higher profit is a source claim. It is untested.
- **The break-even win rate at 3R is 25%, before costs.** With a win of +3R and a loss of -1R, expectancy is zero when `p * 3 - (1 - p) = 0`, so `p = 0.25`. This ignores fees, funding, slippage and the breakeven stop moves. Costs raise it. Plan #2 with a 2R target and no stop moves breaks even at about 33%.
- **Costs to include (plan defaults).** Deribit perpetual fees are assumed to be 0.015% maker and 0.035% taker. This is unverified: the backtest data task (T04 in the plan) records the instrument response and its date. Funding comes from history. Stop slippage is 1 to 2 ticks of $0.50.
- **Published evidence for support and resistance is weak.** The plan found no peer-reviewed study of supply and demand zones. It cites Osler (2000, FRBNY Economic Policy Review): published levels in FX held 60.8% of the time, against 56.2% for random levels. That is a small effect. The plan notes these figures were not re-checked against the paper. A backtest must beat a random-entry baseline, not only show a profit.
- **Known bias in a backtest.** Live stops trigger on mark price. A backtest uses trade price.
- **Many values are guesses.** See section 13. Rows marked low are untuned guesses.

### Go/no-go for testnet

All five are required. They are measured on out-of-sample data, net of costs.

1. Expectancy above 0R, with the 95% bootstrap lower bound above 0.
2. Above the random-entry baseline's 95th percentile.
3. At least 100 out-of-sample trades. If the daily set cannot reach that, also run the Hourly set (60 / 15 / 5) for robustness.
4. Maximum drawdown at most 20% at the chosen `risk_pct` (test at 0.5% to 1%).
5. No single year carries the result.

Validation: anchored walk-forward with 12 months of training and 3 months of testing. A final holdout stays untouched until the go/no-go run.

Live trading after 4 or more weeks on testnet is the owner's decision, not an agent's.
