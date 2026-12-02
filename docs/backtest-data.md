# Backtest bars: loading and aggregation

The backtest replays stored 1-minute candles through the trading engine. The engine reads several timeframes at once (for example 15m, 60m and 1D), so the higher bars are built from the 1-minute data and are never visible before they close. Two modules under `src/backtest/` do this. They add no runtime dependency.

## Bar store (`src/backtest/barstore.js`)

`loadBars({ manifestPath, from, to })` reads the monthly CSV files that `scripts/data/fetch-deribit-history.js` writes (see `docs/data.md`) and returns `{ length, time, open, high, low, close, volume, meta }`. Each column is a `Float64Array`, so about 4.4 million rows take about 210 MB (6 columns, 8 bytes each). Rows with `from <= time_ms < to` are kept (`from` and `to` are epoch ms or date strings; both are optional).

- The CSV files sit next to `manifest.json`. Files whose range does not overlap `[from, to)` are never opened.
- Before parsing, each file's sha256 is compared with the manifest. A mismatch throws `BarStoreError` with code `SHA_MISMATCH`. A missing file, a row count that differs from the manifest, a wrong header, a malformed row, a time that is not on a whole minute, or a time that does not strictly increase (also across files) throws `BarStoreError` too. Nothing is repaired.
- Only 1-minute manifests are accepted (`resolution` must be `1`).
- `meta.manifestGaps` is the sum of the manifest's per-file `gaps` for the loaded files. The store never fills a gap.

## Aggregator (`src/backtest/aggregator.js`)

```js
const { Aggregator } = require('./src/backtest/aggregator');
const agg = new Aggregator({ timeframes: [15, 60, 180, 1440] }); // minutes; these are the defaults
for (const bar of iterateBars(store)) {
  for (const { tf, bar: closed } of agg.push(bar)) { /* a higher bar just closed */ }
}
agg.getBars(60, from, to, now); // closed 60m bars with from <= time < to
```

### Alignment rule

A bucket opens at `floor(time_ms / tf_ms) * tf_ms` (UTC, epoch-aligned) and its bar time is the bucket open time. This matches how Deribit labels a bar: the bar's open time, taken from the API's `ticks`. The close time of a bar is its time plus the timeframe.

Per-timeframe offsets (minutes) shift the bucket start for a timeframe: `new Aggregator({ timeframes: [1440], offsets: { 1440: 480 } })`. The default is no offset.

### Live boundary check (2026-12-02)

One small request each to the public endpoint `https://www.deribit.com/api/v2/public/get_tradingview_chart_data` for `BTC-PERPETUAL`, no key, run on 2026-12-02 against past days:

| Resolution | Window requested | Result |
|---|---|---|
| `60` | 2024-12-31 00:00 UTC to 23:59:59 | 24 candles, first tick 2024-12-31 00:00 UTC, last 23:00 UTC. Every tick is a multiple of 3,600,000 ms: **epoch-aligned, same as the rule above.** |
| `1D` | 2024-12-30 to 2025-01-02 | 4 candles, every tick at **08:00 UTC** (for example 1735545600000 = 2024-12-30 08:00 UTC). **Not midnight-aligned.** |

So the epoch-aligned rule matches Deribit for 60m. For 1D, Deribit's candle runs 08:00 UTC to 08:00 UTC, so a midnight-aligned daily bar covers a different 24 hours and has different OHLC. Pass `offsets: { 1440: 480 }` to reproduce Deribit's daily bar. The default stays midnight-aligned (the task's stated rule), so decide which one the engine should see before the backtest harness is wired up. The 15m and 180m resolutions were not checked.

The live check is a one-off. No test calls the network.

### Emit timing

Each higher bar is emitted exactly once, at the moment its last minute has closed. The simulated clock is the close time of the newest pushed bar (`time` plus the input bar length), or the value given to `advance(now)`. A bucket is emitted when:

1. the clock reaches the bucket end, which for a gap-free stream is when the bucket's last minute is pushed, or
2. the first bar of a later bucket arrives (a bucket whose last minutes are missing), or
3. `advance(now)` is called with `now` at or after the bucket end.

`push` and `advance` return the bars they closed as `{ tf, bar }`, smallest timeframe first. A bar is `{ time, open, high, low, close, volume, minutes, incomplete }`, frozen. Open is from the first minute present, close from the last, high and low are the extremes, volume is the sum.

### Gap policy

- A bucket with some minutes missing is still emitted, with `incomplete: true` and `minutes` set to the number of minutes present.
- A bucket with no minutes at all is not emitted.
- Bars are never invented, interpolated or carried forward.
- Input must be in strictly increasing time order on the input grid. Out-of-order, repeated or off-grid bars, and bars for a bucket already emitted, throw `BarOrderError`.

### Lookahead guarantee

Every read takes the simulated time `now`. `getBars(tf, from, to, now)` returns only bars with `time + tf <= now`, and throws `LookaheadError` if `to > now`. The bar still forming is never returned, and no read path reaches it. The aggregator never calls the wall clock, so the same input always gives the same output.

Aggregating 1m to 60m directly gives the same bars as 1m to 15m to 60m (gaps included), because a coarser bar carries the minute counts of the bars it is built from (`baseMinutes: 15` and the `minutes` field on input bars). A test covers this.
