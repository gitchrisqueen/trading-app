# Backtest bars: loading and aggregation

The backtest replays stored 1-minute candles through the trading engine. The engine reads several timeframes at once (for example 15m, 60m and 1D), so the higher bars are built from the 1-minute data and are never visible before they close. Two modules under `src/backtest/` do this. They add no runtime dependency.

## Bar store (`src/backtest/barstore.js`)

`loadBars({ manifestPath, from, to })` reads the monthly CSV files that `scripts/data/fetch-deribit-history.js` writes (see `docs/data.md`) and returns `{ length, time, open, high, low, close, volume, meta }`. Each column is a `Float64Array`, so about 4.4 million rows take about 210 MB (6 columns, 8 bytes each, arithmetic from the row count in `docs/data.md`, not a measurement). Rows with `from <= time_ms < to` are kept (`from` and `to` are epoch ms or date strings; both are optional).

A CME futures manifest (ES, NQ, GC) is refused with code `FUTURES_GUARDED`; read those with `loadFuturesBars` (see `docs/futures-read-guard.md`).

Produce the data first. The fetcher's default resolution is 1 minute:

```bash
npm run fetch:deribit -- --resolution 1 --from 2023-01-01 --to 2024-01-01 --out data/deribit/BTC-PERPETUAL/1
```

The manifest (`manifest.json` in that folder) must have `resolution: "1"` and, for every entry under `files`, `rows` (whole number), `sha256` (64 lowercase hex characters), `from_ms` and `to_ms` (numbers, `from_ms <= to_ms`); `gaps` is optional. The fetcher writes all of these.

- The CSV files sit next to `manifest.json`. Files whose range does not overlap `[from, to)` are never opened. Funding data is not read.
- Before parsing, each file's sha256 is compared with the manifest. Every failure is a `BarStoreError` with a `code`: `MANIFEST` (bad manifest or entry, including a file name that is not a plain `.csv` name), `IO` (a listed file is missing or cannot be read), `SHA_MISMATCH`, `FORMAT` (wrong header, malformed row, a time not on a whole minute, a time that does not strictly increase, also across files, a row count that differs from the manifest, a file over 256 MiB) and `RANGE` (bad `from` or `to`, or a range of more than 20 million rows). Nothing is repaired.
- The sha256 detects a damaged or partly synced file. It does not stop someone who can write the data folder, because the manifest lives in the same folder.
- Months missing between two manifest files are not reported by the store. `meta.manifestGaps` is only the sum of the per-file `gaps` of the loaded files. A missing month shows up as incomplete or absent higher bars.
- The store never fills a gap.

## Aggregator (`src/backtest/aggregator.js`)

```js
const { loadBars, iterateBars } = require('./src/backtest/barstore');
const { Aggregator } = require('./src/backtest/aggregator');

const store = loadBars({
  manifestPath: 'data/deribit/BTC-PERPETUAL/1/manifest.json',
  from: '2023-01-01', to: '2024-01-01',
});
const agg = new Aggregator({ timeframes: [15, 60, 180, 1440] }); // minutes; these are the defaults

for (const bar of iterateBars(store)) {
  const closed = agg.push(bar); // [{ tf, bar }, ...]: higher bars whose last minute just closed
  // The engine reads only through `now`; agg.now is the close of the bar just pushed.
  const lastHours = agg.getBars(60, agg.now - 24 * 3600000, agg.now, agg.now);
}
// At a step with no input bar (a gap, or the end of the data), move the clock yourself:
agg.advance(Date.UTC(2024, 0, 1)); // closes and emits any bucket whose end has passed
```

`getBars` reads bars already emitted. A bucket with missing minutes appears only after a later `push` or an `advance` past its end. `getBars` never moves the clock.

Memory: the aggregator keeps every emitted bar for the whole run and `getBars` returns a new array on each call, so a wide window read at every step costs time in proportion to the window. About 394,000 bar objects are held for 15m, 60m, 180m and 1D over the same 4.4 million minutes (arithmetic, not a measurement). There is no retention option yet.

### Alignment rule

A bucket opens at `floor(time_ms / tf_ms) * tf_ms` (UTC, epoch-aligned) and its bar time is the bucket open time. This matches how Deribit labels a bar: the bar's open time, taken from the API's `ticks`. The close time of a bar is its time plus the timeframe.

Per-timeframe offsets (minutes) shift the bucket start for a timeframe: `new Aggregator({ timeframes: [1440], offsets: { 1440: 480 } })`. The default is no offset.

Input bars may carry `minutes` (a whole number from 1 to the input bar length, default the input bar length); this is how a coarser bar built from already aggregated bars keeps its minute count.

### Weekly and monthly bars (issue #155)

Deribit's chart data offers resolutions up to `1D` only (the `resolution` values of `public/get_tradingview_chart_data` in Deribit's API reference, read on 2026-12-04, are `1` to `720` minutes and `1D`). It has no weekly or monthly candle to copy, so the aggregator builds them from whole Deribit days, each of which runs 08:00 UTC to 08:00 UTC (the check below):

| Timeframe | Engine value | Key (minutes) | Bucket | Offset |
|---|---|---|---|---|
| Week | `1W` | 10080 | Monday 08:00 UTC to the next Monday 08:00 UTC: the Deribit days that open Monday to Sunday | 6240 (the epoch was a Thursday: 4 days and 8 hours to the first Monday 08:00) |
| Month | `1M` | 43200 | The 1st at 08:00 UTC to the next month's 1st at 08:00 UTC: the Deribit days that open in that calendar month (28 to 31 days) | 480, counted from 00:00 UTC on the 1st |

The week starts on Monday because ISO 8601 weeks do ("Weeks start with Monday and end on Sunday", Wikipedia, "ISO week date", read on 2026-12-04); what other venues use was not checked. Both boundaries sit on Deribit's 08:00 UTC daily open so that a weekly or monthly bar is exactly the Deribit days it holds, and the live connector can build the same bar from Deribit's daily bars. These offsets are in `HistoricalDataConnector.VENUES.deribit.barOffsetsMinutes`. They apply only to a run that asks for `1W` or `1M`; no existing preset uses either. They are keyed by minutes, so a custom timeframe given as a plain 10080 now also opens on Monday 08:00 UTC (before, on the epoch's Thursday at 00:00), and a plain 43200 is a 30-day bucket shifted by 480 minutes. A week can straddle two months: the `1W` bars of the `monthly` preset are not nested in its `1M` bars.

A calendar month has no fixed length, so it is opt-in: `new Aggregator({ timeframes: [43200], calendarMonth: true, offsets: { 43200: 480 } })`. Without `calendarMonth`, 43200 is a fixed 30-day bucket as before. `closeTime(tf, time)` gives a bar's close (the next month's start for a month), and `bucketBounds(t, frame)` gives the bucket of any time. To build from Deribit daily bars, which open at 08:00 UTC, pass `baseMinutes: 1440, baseOffset: 480`: every bucket must start on an input bar's start. A first or last period with days missing is flagged `incomplete`, with its minute count. `HistoricalDataConnector` accepts `1W` and `1M` (not `2W` or `3M`), and refuses `1M` beside a plain 43200-minute timeframe. Since the second #155 PR the engine starts the weekly and monthly presets, and the live `Deribit` connector builds `1W` and `1M` from its daily bars with the same aggregator (`barsFromDays`; [architecture.md](architecture.md), "Market setup (T25)").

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
- Input must be in strictly increasing time order on the input grid. Out-of-order, repeated or off-grid bars, and bars for a bucket already emitted, throw `BarOrderError`. A bad `minutes` value throws `RangeError`, a missing or non-finite field throws `TypeError`. A rejected bar changes no state.

### Lookahead guarantee

Every read takes the simulated time `now`. `getBars(tf, from, to, now)` returns only bars whose close (`time + tf`, or the next month's start for a calendar month) is at or before `now`, and throws `LookaheadError` if `to > now`. The bar still forming is never returned, and no read path reaches it. The aggregator never calls the wall clock, so the same input always gives the same output.

Aggregating 1m to 60m directly gives the same bars as 1m to 15m to 60m (gaps included), because a coarser bar carries the minute counts of the bars it is built from (`baseMinutes: 15` and the `minutes` field on input bars). A test covers this.
