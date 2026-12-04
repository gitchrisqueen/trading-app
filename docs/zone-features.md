# Zone features (task V10)

Facts about a zone's structure, logged with each zone trade so that later work (V07, meta-labelling on zone features)
can ask whether any of them predicts the outcome. The [plan](plans/strategy-alignment-plan.md), section 8, logs them as
features only, because an independent test found no edge in them. **Nothing reads a feature to decide anything.** No
entry, stop, target, size, filter or score changes; the pinned replay tests (ledger, order calls) are unchanged.

Split under the four-hour PR rule: V10a (#238) was the plumbing plus the fair value gap and the order block; V10b
(#239) adds the liquidity sweep, the volume ratios and the nesting.

## Where they are logged

- The engine computes them (all but `nested`, below) when a zone is detected and stores them on the zone as
  `zone.features` (`zonefeatures.featureZones`, next to the odds-enhancer measures), only when a decision callback
  is attached (a backtest), so a live run does no extra work. The decision record of a reversal trade carries them
  as `zoneFeatures` (`decisions.json`), `null` when the zone has none (a legacy-detection zone).
- The trade log (`tradelog.csv`, [backtest-metrics.md](backtest-metrics.md)) has the columns below, appended after the
  old ones. An old run folder or a decision without `zoneFeatures` gives empty cells.
- A break-and-retest trade (V03) has no `zoneFeatures` in this version: it trades a zone that has already broken.

| Column | Decision field | Value |
|---|---|---|
| `zf_fvg_present` | `zoneFeatures.fvgPresent` | true or false |
| `zf_fvg_size_ratio` | `zoneFeatures.fvgSizeRatio` | the gap over the zone height, 0 with no gap, empty at height 0 |
| `zf_order_block` | `zoneFeatures.orderBlock` | true or false |
| `zf_sweep` | `zoneFeatures.sweep` | true or false; empty with too few bars before the zone |
| `zf_legout_volume_ratio` | `zoneFeatures.legOutVolumeRatio` | leg-out volume over the baseline; empty without one |
| `zf_base_volume_ratio` | `zoneFeatures.baseVolumeRatio` | base volume over the baseline; empty without one |
| `zf_nested` | `zoneFeatures.nested` | true or false; empty for a zone on the highest timeframe |

## No look-ahead

A feature reads only bars of the zone's own timeframe that were closed at the decision time `now` (`bar.time + length
<= now`). The bar still forming and every later bar are never read. The newest zone is detected again on every bar (a
new array), so its features are computed again as its leg-out grows; once a newer zone exists the older one keeps the
features it had, so a feature describes the zone as known when it was last detected. A test changes every bar after a
cut time and checks that no decision before it changes.

## Definitions

Notation: a zone is a leg-in, a base and a leg-out ([TradingStrategyDoc](../wiki/TradingStrategyDoc.md); detection in
`src/engine/zones.js`). The leg-out candles are the bars from `firstLegOutTime` to `legOutEndTime`. Let the leg-out
candles be c(i), and p(i), n(i) the bars just before and just after c(i) on the same timeframe. The height of the zone
is `|proximal - distal|`. The spec is silent on both features, so these are the simplest standard definitions.

**Fair value gap** (three-candle imbalance, in or at the leg-out). For each leg-out candle c(i) that has a closed
candle after it, the gap is, for a demand zone, `low(n(i)) - high(p(i))`, and for a supply zone `low(p(i)) -
high(n(i))`. The first leg-out candle's p is the last base bar, and the last leg-out candle's n is the first bar after
the leg-out, which is why the gap is "in or at" the leg-out. `fvgPresent` is true when the largest gap over the
leg-out is above 0 (wicks that only touch are not a gap). `fvgSizeRatio` is that largest gap divided by the zone
height; 0 when there is none; null (empty in the CSV) when the height is 0. Reads: the last base bar, the leg-out bars
and the bar after them, all closed. A leg-out candle whose next bar has not closed is skipped.

**Order block.** A narrow reading, not the search-back one some practitioners use: true when the last base candle
itself is of the opposite colour to the leg-out, a down candle (close below open) for a demand zone and an up candle
for a supply zone. A doji is not one. An opposite-coloured candle earlier in the base, or in the leg-in, is not looked
for. Reads: the last base bar only. No candle lies between the last base candle and the leg-out, because the base is
the run of boring candles that ends where the leg-out begins.

**Liquidity sweep.** A simple stop-run proxy (not a swing-pivot definition), with N untuned; a pivot-based variant is
a later option. Let N = 10 (`LOOKBACK`). For each bar from the leg-in's first bar to the first leg-out candle, take
the lowest low (demand) or highest high (supply) of the N bars before it. The bar sweeps when it pierces that level
(low below it, or high above it) and closes back on the zone's side of it (close above it for demand, below for
supply); touching the level is not piercing and closing on it is not closing back. `sweep` is true when any bar of the
formation sweeps. The N bars before a formation bar include the earlier leg-in and base bars, so a base wick under the
leg-in's low counts. It is empty when no bar of the formation has N bars before it. The leg-in bars themselves rarely
qualify, because an exciting leg-in candle closes beyond the level; the wick of a base candle or of the first leg-out
candle is what usually does. N is a research default, chosen as a short swing window shorter than the engine's default
bar retention below the zone scan (15 bars; `atrPeriod` + 1), so a run that evicts old bars logs what a run that keeps
them logs. With `atrPeriod` under 9 the engine keeps fewer bars than N: `engine.zonefeatures` runs a replay with
`atrPeriod: 3` to check it, but it is not proven for every period.

**Volume ratios.** The baseline is the mean volume of the N bars before the leg-in. `legOutVolumeRatio` is the mean
volume of the closed leg-out bars over the baseline, and `baseVolumeRatio` the mean volume of the base bars over it.
Both are empty when the baseline is missing, has fewer than N bars or is not above 0, or when a bar of the part has no
volume. A leg-out whose last bars have not closed yet is read as far as it has closed.

**Nesting.** True when a zone of the same side (demand with demand, supply with supply) on a higher timeframe holds
this zone's price range: the higher zone's low edge is at or below this zone's low edge, and its high edge at or above
this zone's high edge (equal edges count; the edges are the proximal and distal lines). Unlike the other features it
is worked out at the decision, not when the zone was detected, from the zones each timeframe above this one holds
then: detected from closed bars only, and not yet invalidated, so a zone broken before the decision does not count.
(Reading it at detection would make it depend on when a bounded run hands back a zone it had set aside, and a run that
evicts old bars would log what a run that keeps them does not.) A zone on the highest timeframe has no value (empty).
Reads: the proximal and distal lines and the type of each zone, no bars.

**Limits for later use.** A zone whose features came out empty when it stopped being the newest zone keeps them empty;
the newest zone is recomputed on each bar. The volume baseline is a plain mean with no time-of-day adjustment.
`nested` is the value at the decision and cannot be rebuilt from the stored zone alone, so V07 should use the logged
value. The features are correlated and several are logged at once: V07 should fix its feature set beforehand and
correct for the number tested, as the plan's multiple-testing rules require.