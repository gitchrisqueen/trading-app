# Zone features (task V10)

Facts about a zone's structure, logged with each zone trade so that later work (V07, meta-labelling on zone features)
can ask whether any of them predicts the outcome. The [plan](plans/strategy-alignment-plan.md), section 8, logs them as
features only, because an independent test found no edge in them. **Nothing reads a feature to decide anything.** No
entry, stop, target, size, filter or score changes; the pinned replay tests (ledger, order calls) are unchanged.

Split under the four-hour PR rule: V10a (#238) is the plumbing plus the fair value gap and the order block, below.
V10b (#239) adds the liquidity sweep, the volume ratio and the nesting, and extends this page.

## Where they are logged

- The engine computes them when a zone is detected and stores them on the zone as `zone.features`
  (`zonefeatures.featureZones`, next to the odds-enhancer measures), only when a decision callback is attached (a
  backtest), so a live run does no extra work. The decision record of a reversal trade carries them as `zoneFeatures`
  (`decisions.json`), `null` when the zone has none (a legacy-detection zone).
- The trade log (`tradelog.csv`, [backtest-metrics.md](backtest-metrics.md)) has the columns below, appended after the
  old ones. An old run folder or a decision without `zoneFeatures` gives empty cells.
- A break-and-retest trade (V03) has no `zoneFeatures` in this version: it trades a zone that has already broken.

| Column | Decision field | Value |
|---|---|---|
| `zf_fvg_present` | `zoneFeatures.fvgPresent` | true or false |
| `zf_fvg_size_ratio` | `zoneFeatures.fvgSizeRatio` | the gap over the zone height, 0 with no gap, empty at height 0 |
| `zf_order_block` | `zoneFeatures.orderBlock` | true or false |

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
candle after it, the gap is, for a demand zone, `low(n(i)) - high(p(i))`, and for a supply zone
`low(p(i)) - high(n(i))`. The first leg-out candle's p is the last base bar, and the last leg-out candle's n is the
first bar after the leg-out, which is why the gap is "in or at" the leg-out. `fvgPresent` is true when the largest gap
over the leg-out is above 0 (wicks that only touch are not a gap). `fvgSizeRatio` is that largest gap divided by the
zone height; 0 when there is none; null (empty in the CSV) when the height is 0. Reads: the last base bar, the leg-out
bars and the bar after them, all closed. A leg-out candle whose next bar has not closed is skipped.

**Order block.** A narrow reading, not the search-back one some practitioners use: true when the last base candle
itself is of the opposite colour to the leg-out, a down candle (close below open) for a demand zone and an up candle for
a supply zone. A doji is not one. An opposite-coloured candle earlier in the base, or in the leg-in, is not looked for.
Reads: the last base bar only. No candle lies between the last base candle and the leg-out, because the base is the run
of boring candles that ends where the leg-out begins.
