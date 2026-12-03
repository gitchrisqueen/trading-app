# Trading strategy rulebook transcribed from the diagrams

Source: wiki/TradingStrategyDoc.md and wiki/images/image1.png to image35.png.
All 35 images were opened and read. None unreadable.
Rows tagged "(md)" come from the markdown text of TradingStrategyDoc.md, not from an image. Where an image and the md differ, both are shown.
Rule: "ambiguity" = what is not precise enough to code.

Image to heading map (from the md): Terms: 2, 34, 28. Charting: 30. Supply & Demand: 19, 32, 13. Zones: 15, 25, 1, 8, 4, 26, 11. Curve: 14. Trend: 35, 7, 10. MTF analysis: 27, 16, 33, 5. Entry types: 21. Exit: 3, 20. Odds enhancers: 29, 24, 31, 17. Order types: 22, 12, 18, 23, 9. Bracket: 6.

---

## 1. Candles (image30, md)

| Rule | Exact values | Src | Ambiguity |
|---|---|---|---|
| Candle anatomy: High, Low, Open, Close; two candles drawn (close above open, open above close) | no numbers | image30 | none |
| Body = Open - Close; Range = High - Low | formula | md | sign of body; use of absolute value not stated |
| Boring candle: body <= 50% of range | 0.50 | md only (not in image30) | Doji or zero-range candle (range 0) undefined |
| Exciting candle: body > 50% of range | 0.50 | md only | none beyond range 0 |
| Core strategy uses levels made of Boring candles followed by a series of Exciting candles | | md | "series" length undefined (min 1? 2? 3?) |
| Exciting candles: institutions not chasing price, less activity inside bodies | | md | narrative |
| Chart time-frame sets (md): Hourly trader 60/15/5 min; Daily trader Daily/60/15; Weekly trader Weekly/Daily/240 or 60 min; Monthly trader Monthly/Weekly/Daily | | md | Mapping to HTF/ITF/LTF is implied by order only; "240 / 60" for weekly LTF is an either/or |

## 2. Zone anatomy (image2, image19, image32, image13)

| Rule | Exact values | Src | Ambiguity |
|---|---|---|---|
| Every zone = Leg-In, then Base, then Leg-Out, left to right | 3 elements | image2 | none |
| Leg-In: price action before the base; should be Exciting candles; can be a Rally or a Drop | | image2 | Whether leg-in is mandatory for detection; minimum size |
| Base: between leg-in and leg-out; made of Boring candles; "where the unfilled orders are" | | image2 | Max number of base candles for validity (only the Time enhancer scores it, 0 points beyond 6) |
| Leg-Out: "explosive" price action after base; Exciting candles. Rally gives a Demand zone; Drop gives a Supply zone | | image2 | "Explosive" has no number |
| The origin of any move in price is where supply and demand are out of balance; this is where low risk, high reward, high probability entries are | | image19 | narrative |
| Two core setups only: DBR (Drop-Base-Rally) = Demand = BUY; RBD (Rally-Base-Drop) = Supply = SELL | | image32, image13 | RBR and DBD continuation patterns are not shown in any image. Whether a leg-in of the opposite direction is required (DBR needs a drop leg-in) is shown only by example |
| In the pictured DBR/RBD the base has 3 candles; the yellow zone is the base only | | image32 | Example only |

## 3. Zone identification (image25, image8, image4, image26, image11)

Demand (image25). Supply (image8) is the mirror.

| Step | Rule | Src | Ambiguity |
|---|---|---|---|
| 1 | Start with current price on the chart | image25, image8 | Which candle is "current": last closed or forming |
| 2 | Without cutting through candles, look down and left (supply: up and left) until you find the origin of a very strong ("explosive") rally (supply: drop) | image25, image8 | "Without cutting through candles" = the line of sight must not cross any candle body or wick, so the search stops at the first candle that blocks it. Not specified: wick vs body, how many candles blocked. "Very strong" has no threshold |
| 3 | Using the Boring/Exciting technique, draw Proximal and Distal lines from the origin of the rally (drop) and extend them forward | image25, image8 | Forward extension until when (invalidation not given) |

Draw procedure, same for supply and demand (3-step process, going right to left):

| Step | Rule | Src | Ambiguity |
|---|---|---|---|
| 1 | Draw a vertical line precisely on top of the exciting candle that identifies the BEGINNING of the Leg-Out. A leg-out is a series of exciting candles. Step 1 focuses only on the FIRST exciting candle at the very beginning of the move | image4 | Candle is the first exciting candle of the run; no max run length or minimum number of exciting candles. Whether a single boring candle inside the run ends it |
| 2 | Draw a second vertical line precisely on top of the exciting candle that identifies the END of the Leg-In. A leg-in is a series of exciting candles. Step 2 focuses only on the LAST exciting candle at the very end of the move | image26 | Same. Whether the leg-in candle's body or wick bounds the zone |
| 3 | Place Proximal and Distal lines accurately and erase the vertical lines | image11 | Everything between the two vertical lines is the DBR/RBD; whether the two bounding exciting candles are inside the range for the distal (wick) calculation is not explicit (image1 says the lowest wick of the entire Drop-Base-Rally) |

## 4. Line placement (image1, image15, md)

| Rule | Exact values | Src | Ambiguity |
|---|---|---|---|
| Proximal = line closest to current price; Distal = farthest from current price | | image15 | none |
| Supply zone is above current price (distal on top, proximal under it); Demand zone is below current price (proximal on top, distal under it) | | image15 | none |
| DEMAND: proximal line at the very highest candle BODY in the base | highest body top | image1 | Highest body among base candles only (leg-in and leg-out candles excluded, per drawing: the first leg-out body extends below the line) |
| DEMAND: distal line at the very lowest WICK of the entire Drop-Base-Rally | lowest low | image1 | "Entire DBR": from leg-in's last candle through leg-out start, or all leg-in and leg-out candles |
| SUPPLY: mirror (proximal = lowest body of base, distal = highest wick of entire RBD) | | not drawn explicitly; image32 and image19 show it by example; image8 only says "Proximal and Distal" | Mirror is inferred. Image32's RBD shows the top line at the top of base wicks and the bottom line at the bottom of base bodies |
| md: proximal "can be drawn in 3 areas": top of the candle stick, top of candle body, bottom of candle body | | md | Contradicts image1 (single body rule). No rule for choosing among the three |
| md: distal "must be drawn at the bottom of the candle stick" | | md | Demand only. Stated without supply counterpart |
| Zone is a region between 2 horizontal lines; zone height = risk reference (image17 shows risk as the zone height "1") | | image15, image17 | Zone height vs stop buffer (stop "just beyond distal" is not in any image) |

## 5. Freshness (image29; image28 is the Terminology slide and says nothing about freshness)

| Rule | Value | Src | Ambiguity |
|---|---|---|---|
| "Fresh" = a Supply or Demand level that price has not returned to since it formed (image29 labels it "Fresh Level" and asks "Has price returned to the zone?"). The words "touched" and "pierced" are not on any diagram | | image29 | "Touched" and "pierced" are used as synonyms. Touch = any entry into the zone? Wick or close? Penetration depth not given |
| Not-fresh examples show price returning to the zone once (1st retracement) and again (2nd retracement), circled at the zone line | | image29 | Same |
| Score Best = 3: fresh level, no return | 3 | image29 | |
| Score Good = 1.5: price returned once, a "1st Retracement" | 1.5 | image29 | Retracement counted as touching the proximal line? entering the zone? Depth to count |
| Score Poor = 0: "2nd Retracement" (price returned a second time or more; pictures show 1st and 2nd returns) | 0 | image29 | Poor for 2 or more returns? Multiple candles inside zone on one visit = 1 or many returns |
| Same table for Supply (Short) and Demand (Long), mirrored | | image29 | |
| Lesson: the fresher the level, the higher the probability that price turns | | image29 | |
| md: "Want to be looking for Fresh levels" | | md | Curve step uses "nearest Fresh" zones; fresh = score 3 only, or also score 1.5? Not stated |

## 6. Curve (image14, image27, image16, image33)

Curve steps (image14), going right to left:

| Step | Rule | Ambiguity |
|---|---|---|
| 1 | Identify the nearest Fresh Supply zone | Nearest to current price, above it. What if none exists, or price is inside the zone |
| 2 | Identify the nearest Fresh Demand zone | Same, below |
| 3 | Using the PROXIMAL lines as the reference, divide the range between the nearest Supply and nearest Demand zones into 3 equal sections (thirds). Labels top to bottom: High in the Curve, Equilibrium, Low in the Curve | Range runs from supply proximal (its lower line) down to demand proximal (its upper line); image shows the dashed boundaries at exactly 1/3 and 2/3. Behavior exactly on a boundary or outside the range not given. Which candle price (close?) places "current price" |

HTF is used for the curve (md). Curve label meaning per MTF flowcharts:

| Curve | Trend | Short-term action text (image) | Src |
|---|---|---|---|
| High on the Curve | Uptrend | Look to SELL in Big Picture Supply Zone. Best profit potential | image27 |
| High on the Curve | Downtrend | Wait for Pullback to smaller timeframe Supply Zone for a short opportunity | image27 |
| Low on the Curve | Uptrend | Wait for Pullback to smaller timeframe Demand Zone for a Long opportunity | image16 |
| Low on the Curve | Downtrend | Look to BUY in Big Picture Demand Zone. Best profit potential | image16 |
| Equilibrium | Uptrend | Wait for Pullback to smaller timeframe Demand Zone for a Long opportunity | image33 |
| Equilibrium | Downtrend | Wait for Pullback to smaller timeframe Supply Zone for a short opportunity | image33 |
| Equilibrium (footer) | | "Lower Probability Trading Offered in this area" | image33 |

Flowchart layers: Long Term = "What is the Curve Location?"; Intermediate Term = "What is the trend direction?"; Short Term = "Supply or Demand Zone?".

Ambiguity for the flowcharts: "Big Picture" zone vs "smaller timeframe" zone: which time frame is which, and how a "wait for pullback" is detected (zone formation on LTF, trigger). The flowcharts have no Sideways branch; the matrix (image5) does.

## 7. Trend (image35, image7, image10)

| Rule | Value | Src | Ambiguity |
|---|---|---|---|
| Basic approach: focus on Pivot Highs and Pivot Lows | | image35 | Pivot definition (bars left/right) absent. Rows in the picture are zigzag pivots |
| Uptrend = Higher Lows, and optionally Higher Highs (HL/HH) | | image35 | "Optionally": is HL alone enough? Appears yes |
| Downtrend = Lower Highs, and optionally Lower Lows (LH/LL) | | image35 | Same |
| Sideways = relatively Equal Highs and Lows | | image35 | "Relatively equal" has no tolerance |
| Steps, right to left: (1) start with current price (2) follow the candles and identify 2 Pivot Highs and 2 Pivot Lows (3) classify: HL/HH = Uptrend; LH/LL = Downtrend; Relatively equal H and L = Sideways | N = 2 highs, 2 lows | image7, image10 | Mixed cases (HH with LL, LH with HL) not classified. Current in-progress swing counted or not |
| Example uptrend labelled HH, HL, HH, HL; example downtrend labelled LL, LH, LL, LH | | image7, image10 | |
| Trend is assessed on the Intermediate Time Frame, can be Up, Down or Sideways; trend = price moving from larger TF supply to larger TF demand or vice versa | | md | |
| "What will the trend be next" = Anticipatory Trend Analysis, covered in XLT (not provided) | | md | Rules not in material; use conventional pivots only |

## 8. Strategy decision matrix (image5)

Rows = curve location. Columns = zone type, then trend. Complete, 18 cells.

| Curve | Supply / Down | Supply / Side | Supply / Up | Demand / Down | Demand / Side | Demand / Up |
|---|---|---|---|---|---|---|
| High in the Curve | Sell | Sell | Sell | Wait | Wait | Wait |
| Equilibrium | Sell | Sell | Wait | Wait | Buy | Buy |
| Low in the Curve | Wait | Wait | Wait | Buy | Buy | Buy |

Title: "Strategy. Combine supply, demand, curve and trends. What action to take and when to take it."

Reading: High curve = only sell supply. Low curve = only buy demand. Equilibrium = sell supply unless uptrend, buy demand unless downtrend.

Ambiguity: "Sell" and "Buy" mean act at that zone type on the LTF; the flowcharts (image27, 16, 33) refine to "big picture zone" or "pullback to smaller TF zone", and the matrix does not say which per cell. "Wait" = no trade. No priority rule when several zones qualify. Counter-trend "Sell" in High + Uptrend is labelled "best profit potential" in image27.

## 9. Entry types (image21, md)

| Entry | Advantages | Disadvantages | Src |
|---|---|---|---|
| Limit Entry #1 | Probability of meeting entry is the highest; set-and-forget strategy on most platforms | Higher risk than Zone Entry; lower reward than Zone Entry; greatest unknown, increasing chance of stopping out | image21 |
| Zone Entry #2 | Risk is lowest of entry types; reward is the greatest of entry types; probability of meeting entry higher than #3 | Lower probability of meeting entry (than Limit); non-automated entry on most platforms | image21 |
| Confirmation Entry #3 | Risk same as Limit Entry; reward same as Limit Entry; less chance of stopping out | Lowest probability of meeting entry; non-automated entry on most platforms | image21 |

md mechanics:

| Rule | Src | Ambiguity |
|---|---|---|
| Limit: a Sell limit placed before price reaches the proximal line, with a Buy stop order just above the Distal line (short); a Buy limit before proximal, with a Sell stop just below Distal (long) | md | "Just above/below": no tick or percent buffer. Limit price exactly at proximal? "before price reaches" |
| Zone: Sell limit or market when price is anywhere inside the supply zone (buy, inside demand). Platforms can't automate; use contingent orders | md | "Anywhere inside": trigger price not defined |
| Confirmation: price rallies into Supply, reverses and crosses below the proximal line then Sell Short; drops into Demand, reverses and crosses above proximal then Buy | md | Reversal definition; cross on close or touch. Order type implied: Stop Limit "for confirmation entries or breakouts" (image23). Whether stop is at distal |

## 10. Exit and trade management (image3, image20, md)

| Rule | Value | Src | Ambiguity |
|---|---|---|---|
| Plan a Target and Stop before entry; Target must be at least 3:1 reward to risk | 3:1 | md | "As a beginner" qualifier in Terms |
| Exit before competitive buying/selling begins (just before the opposing Supply/Demand level) | | md | Distance "just before" undefined |
| Move stop only toward profitability | | md | |
| Trail Stop (TS) = a protective stop that follows price | | image3 | |
| TS types: Points or Percentage (automatic in most platforms); Moving Averages (sometimes automated); Supply and Demand = Technical Trail Stop (manually applied in most cases) | | image3 | Point, percent and MA period values absent |
| Outcome labels: TS Points: "Higher Winning Percentage"; TS MA: "Higher Winning Percentage"; TS Supply Demand: "Higher Profits" | | image3 | |
| Technical Trail Stop rule 1: after entry, place the initial stop under the nearest Demand Zone | | image20 | Buffer under distal not given |
| Technical Trail Stop rule 2: every time a Supply Zone is violated, move the stop under (a newly formed) Demand Zone | | image20 | "Violated" = price breaks above the supply zone (red lines are broken); close or touch? Which demand zone counts as newly formed (nearest below, fresh?). Only the long side is drawn; short side is mirror, not drawn |
| Preset Plan #1: at 2:1 move stop to breakeven; at 3:1 take profit. Lower risk, may reduce probability of hitting target; can lead to higher profits | 2:1, 3:1 | md | Breakeven exact (fees) |
| Preset Plan #2: at 1:1 move stop to breakeven; at 2:1 take profit. Higher win percentage | 1:1, 2:1 | md | Conflicts with the 3:1 minimum target rule above. Not an image |
| Position size: risk at most 2% of account per trade; shares = risk amount / risk per trade | 2% | md | Risk per unit is entry minus stop |

## 11. Odds enhancers (image29, image24, image31, image17)

| Enhancer | Question | Best | Good | Poor | Src |
|---|---|---|---|---|---|
| Freshness (LTF level structure) | Has price returned to the zone? | 3 | 1.5 | 0 | image29 |
| Strength | How did price leave the zone? | 2 | 1 | 0 | image24 |
| Time | How much time did price spend at the zone? | 2 | 1 | 0 | image31 |
| Profit Zone (HTF curve location) | How far is the opposing fresh zone? | 3 | 1.5 | 0 | image17 |

Maximum with the four shown enhancers: 3 + 2 + 2 + 3 = 10.

Details:

| Enhancer | Detail | Ambiguity |
|---|---|---|
| Freshness | Best: no return. Good: 1st retracement. Poor: 2nd retracement. See section 5 | Retracement depth |
| Strength | Image: Best = very few big candles leaving the zone, a steep move; Good = a moderate run of candles; Poor = many overlapping candles incl. counter-color ones, shallow slope. Lesson: the stronger the move away from a level, the more out of balance supply and demand is. md text adds degrees: Best = 60 degrees or higher; Good = 45 to 60; Poor = below 45. NO degrees appear in image24 | 45 degrees on what chart scale (price per bar axis scaling)? From which candle to which candle? How many bars? Degrees come only from the md text |
| Time | Image: Best base about 1-3 candles (picture shows 2-3 with the yellow box), Good more candles (about 5), Poor many (about 9) spanning the zone width. md numbers: Best = 3 or fewer candles in the base; Good = 4 to 6; Poor = more than 6. Lesson: the less time price spends at a level, the more out of balance | Which candles count as base: all boring candles, or candles overlapping zone. Candles equal to 3 or 4 boundary consistent with md |
| Profit Zone | Risk = "1" (spans the zone height in the drawings). Reward: Best >= 3, Good >= 2, Poor <= 2. Lesson: the larger the profit margin potential, the greater the probability. Supply short and demand long mirrored | At exactly 2 both Good (>=2) and Poor (<=2) apply. Reward measured from zone proximal (entry) to opposing zone's proximal or distal line? "Fresh" opposing zone required |
| Framework (md) | Scoring system measuring quality from Level Structure (how the level looks), Curve Location (where the level is), Key Conditions (environment). 5 types listed: Level Structure, Curve Location, Key Conditions, Asset-Class Specific, All Asset Classes. Trader picks the minimum score per risk aversion | Only the four above have images. Key Conditions, Asset-Class Specific and All-Asset-Classes enhancers are not defined anywhere. No minimum score is given |
| md: Level Structure is LTF; Curve Location is HTF | | |

## 12. Order types (image22, image12, image18, image23, image9, image6)

| Order | Definition | Used for | Positives | Negatives | Src |
|---|---|---|---|---|---|
| Market | Aggressive; filled at the price available at the moment of process | Entering and exiting a position immediately | Immediate execution | Slippage (not getting the inside bid/ask) | image22, image9 |
| Limit | Passive; limited to the price specified or better (all orders require a quantity) | Specifically planned entries and exits | No slippage; may get price improvement | May only get a partial fill or not get filled at all | image12, image9 |
| Stop Market | Triggered at a specific price; once triggered a Market order is placed to exit | Stop Loss to exit trade | Risk management; you will get out | Possible slippage | image18, image9 |
| Stop Limit | Triggered at a specific price; once triggered a limit order is placed to enter or exit. Not for the novice trader | Confirmation Entries or Breakouts (image23); Stop Loss or breakout entries (image9) | You MAY get filled at a better price | Dangerous to use as a protective stop; no guarantee you will get filled. "Do not use as protective stop!" | image23, image9 |
| md: primarily use Limit orders for Entry, Limit orders for Target, Stop Market orders for losses | | | | | md |
| md heading says Market Order is "used as our stop loss" | | | | | md, contradicts image22 (market = enter or exit immediately) |

S.E.T. Summary: Buy (image6). Sell side is not shown; mirror inferred.

| Part | Order | Price location |
|---|---|---|
| Profit Target | Sell Limit | Above current price |
| Entry | Buy Market or Limit | At current price or below |
| Stop | Sell Stop Market | Below current price |

md: a bracket order sets entry, stop and exit at once.

## 13. Terminology and misc (image2, image34, image28, image19, image32, image13, image30)

| Term | Definition | Src |
|---|---|---|
| Fill(ed) | When a trade order's entry price is met and the trade becomes live in the market | image34 |
| Execution | The completion of a Buy, Sell, Short, or Cover order | image34 |
| Slippage | The difference between the quoted price at the time the order is sent, and the price at which the trade actually executes | image34 |
| Distal / Proximal | Farthest from / closest to current price | image15 |
| Setups in Summary | Demand, DBR, BUY; Supply, RBD, SELL | image13 |

---

## Top ambiguities for coding

1. Strength: image24 has no angles; "60/45 degrees" appears only in md. Chart scale and measured span undefined.
2. Freshness: depth of penetration, wick vs close, and what counts as a 1st or 2nd "retracement".
3. Profit zone: boundary overlap at 2 (Good >= 2, Poor <= 2); reward endpoint (opposing proximal or distal); risk = zone height?
4. Pivot definition for trend; tolerance for "relatively equal"; mixed HH/LL cases.
5. "Origin of a very strong rally" and "without cutting through candles": no threshold, no stop rule for the look-back.
6. Number of exciting candles required in a leg-in or leg-out; whether one boring candle breaks a run.
7. Which candles bound the distal (leg-in or leg-out wicks) and supply mirror rules; md contradicts image1 on proximal choices.
8. Curve: no fresh zone, price inside a zone, price exactly on a third boundary.
9. Matrix "Buy/Sell" vs flowchart "big picture zone" vs "pullback to smaller TF zone": zone TF per cell undefined.
10. No minimum odds-enhancer score, no stop buffer, no entry buffer; Key Conditions and asset-class enhancers undefined.

---

## Rules in the diagrams that wiki/TradingStrategyDoc_text_only.md gets wrong or omits

Compared against wiki/TradingStrategyDoc_text_only.md.

WRONG or invented (contradicts the images):

1. Section 8 replaces the decision matrix (image5) with a "scoring system". The real matrix is a deterministic 18-cell table (section 8 above). Text-only says Equilibrium is "more selective, prefer alignment" and never states: Equilibrium + Supply + Sideways = Sell, Equilibrium + Demand + Sideways = Buy, High + any trend + Supply = Sell, Low + any trend + Demand = Buy, Supply at Low = Wait, Demand at High = Wait.
2. Section 11.4 and 11.5: "min_setup_score = 6.0" appears in no image or md. The material gives no minimum score. Maximum of the four shown enhancers is 10.
3. Section 11.2 strength: replaces the diagram with quantile or return thresholds. The image has no numbers; the md has 60/45 degrees. Text-only drops the degree values.
4. Section 5.1: default time frames 4H/1H/15m are not from the material. The md gives four trader types (60/15/5, Daily/60/15, Weekly/Daily/240-60, Monthly/Weekly/Daily).
5. Section 4.4 "fresh until any subsequent candle overlaps the zone" is only the Best=3 case; image29 gives a 1st retracement score of 1.5 and a 2nd of 0, and the "touched (pierced)" wording is not on image28 (a Terminology slide) or image29. Section 11.1 keeps the 3/1.5/0 scoring, so sections 4.4 and 11.1 are inconsistent with each other.
6. Section 4.3 turns the md's 3 proximal placements into `proximal_mode body/wick`. Image1 gives exactly one demand rule (highest body in base); the md's three options contradict it. Not flagged.
7. Section 9.2 omits that Zone Entry has the LOWEST risk and GREATEST reward (image21); it calls limit the "primary automation-friendly" entry with no trade-off data.
8. Section 4.1 "stop goes just below distal" is not in any image (image20 shows the initial stop under the zone/nearest Demand Zone, no buffer given). Presented as source rule.
9. Section 10.1 makes Plan #1 the "default for v1" and exposes `take_profit_at_r` 3.0; fine for md, but Plan #2 (1:1 and 2:1) conflicts with the "at least 3:1 target" rule, and text-only does not note the conflict.
10. Section 7 trend: says Uptrend = HH/HL. Image35 says Higher Lows and OPTIONALLY Higher Highs (downtrend: Lower Highs and optionally Lower Lows). Text-only requires both and does not say 2 pivot highs and 2 pivot lows.

OMITTED:

11. The whole decision matrix and the three MTF flowcharts (image27, 16, 33): "Look to sell in Big Picture supply zone, best profit potential" (High + Uptrend), "Wait for pullback to smaller timeframe supply zone" (High + Downtrend), and so on, plus "Lower Probability Trading Offered in this area" at Equilibrium.
12. Zone-drawing steps (image25, 8, 4, 26, 11): look left "without cutting through candles", vertical line on the FIRST exciting candle of the leg-out, second vertical line on the LAST exciting candle of the leg-in, then draw lines and erase verticals.
13. Leg-In / Base / Leg-Out definitions: text-only mentions them, but omits "Base is where the unfilled orders are" and leg-out as "explosive".
14. Curve step: going right to left, nearest FRESH supply and nearest FRESH demand (text-only has nearest fresh; omits the right-to-left order and the dashed third-boundary picture).
15. Technical Trail Stop rules (image20): initial stop under the nearest Demand Zone; each time a Supply Zone is violated, move the stop under a newly formed Demand Zone. Text-only lists "Supply/demand-based" with no rule. Also omits that TS Points and MA give a higher winning percentage and TS Supply Demand gives higher profits, and omits Percentage as a TS type.
16. Entry-type comparison table (image21).
17. All order-type content (image22, 12, 18, 23, 9) and S.E.T. Summary: Buy (image6: Sell Limit target above price, Buy Market or Limit entry at or below price, Sell Stop Market stop below price). Text-only never says to use Stop Market for the stop and that Stop Limit must not be a protective stop.
18. Terminology images: Fill, Execution, Slippage (image34).
19. Time enhancer image detail (image31) and Profit Zone picture show risk as the zone height; text-only uses entry-to-stop distance (equivalent only if the stop sits at distal).
20. Position sizing "2% rule" is in text-only (correct); but "Sideways" is mentioned in trend and never used in the decision logic.
