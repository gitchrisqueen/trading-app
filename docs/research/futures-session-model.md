# Session model for ES, NQ and GC futures (design only, issue #403)

Design only. No code changes in this PR, and nothing here has been run. It says what the backtest would have to do to
replay CME equity-index and gold futures with the `daily` and `hourly` presets. Facts about the exchange are cited to a
public page read on 2026-12-07; anything not cited is marked as a design choice or as **to verify** against CME's own
calendar before it is relied on. The data and its price are in [cme-futures-data-quote.md](cme-futures-data-quote.md).

## 1. Sessions, hours and time zone

CME Globex trades ES (E-mini S&P 500), NQ (E-mini Nasdaq-100) and GC (gold) almost around the clock. All times below
are US Central Time (CT), the exchange's time zone for these products.

| Item | ES and NQ | GC |
|---|---|---|
| Globex week | Sunday 17:00 CT to Friday 16:00 CT | Sunday 17:00 CT to Friday 16:00 CT |
| Daily maintenance break | 16:00 to 17:00 CT, Monday to Thursday | 16:00 to 17:00 CT, Monday to Thursday |
| Length of one session | 23 hours, 17:00 CT (previous calendar day) to 16:00 CT | same |
| Source | https://www.cmegroup.com/articles/faqs/faq-e-nano-equity-index-futures.html (the page says the e-nano products follow the E-mini hours: Sunday 18:00 to Friday 17:00 ET, break 17:00 to 18:00 ET) and https://www.cmegroup.com/markets/equities/files/equity-index-sector-futures-overview.pdf | https://www.cmegroup.com/markets/metals/precious/gold.contractSpecs.html (Globex Sunday to Friday 18:00 to 17:00 ET, 60-minute break from 17:00 ET) |

- **RTH versus overnight.** CME defines no "RTH" for these contracts. The two session labels are a convention:
  for ES and NQ, regular trading hours are the cash equity session, 09:30 to 16:00 ET (08:30 to 15:00 CT), and the rest
  of the Globex day is overnight. For GC the old floor hours ended with the 12:30 CT settlement time; the contract page
  gives trading termination as 12:30 CT on the third last business day of the contract month. **To verify** on CME's
  trading-hours page (it timed out when read on 2026-12-07) before any RTH filter is coded.
- **The method's own view.** The strategy document names no market and no session (`wiki/TradingStrategyDoc.md`), so
  this design **keeps the full Globex session** for zone detection and fills, and treats RTH as a later, separate
  variant (a second run, never a changed default). Reason: the BTC runs saw 24 hours a day, so the closest like-for-like
  test is the full session; an RTH-only run changes two things at once.
- **Weekends.** The Friday 16:00 CT close to Sunday 17:00 CT open is a 49-hour gap, kept as a gap (section 3).

## 2. Trade date and the daily candle

- **Trade date.** A session belongs to the calendar date on which it **ends** (16:00 CT). The 17:00 CT Sunday open is
  part of Monday's trade date. This is what the `ts_ref` field of Databento's statistics records holds (the trading session date) (https://databento.com/docs/venues-and-datasets/glbx-mdp3, "Settlement and statistics").
- **The daily candle closes at the exchange session close.** The `1D` bar of a trade date runs from 17:00 CT the
  previous evening to 16:00 CT, so its open is the first trade after the break and its close is the last trade before
  16:00 CT. It is **not** a UTC-day bar: Databento's `ohlcv-1d` uses UTC dates, so do not use it
  (https://databento.com/docs/schemas-and-data-formats/ohlcv).
- **Gaps are kept, not filled.** A daily bar opens at the first trade of its session, not at the previous close, so
  overnight and weekend gaps show as a difference between the previous close and the next open, as in the BTC runs
  (`docs/backtest-data.md`, "Gap policy": bars are never invented, interpolated or carried forward). Nothing in this
  design smooths a gap. The simulated broker's `restingGapFill` option decides what price a resting limit gets when a
  bar opens past it (`src/backtest/simbroker.js`); this design leaves its default and records the choice in the run's
  config.
- **Settlement is not the close.** The official daily settlement is a separate price (Databento `statistics`), set in a
  settlement window. The candle close is the last 1-minute trade close. Both are kept: the candle drives zones, the
  settlement is used only to check the data and, if the owner chooses, for a settlement-based roll.

## 3. Building each preset from 1-minute bars across sessions

Presets (`src/engine/market.js`, `TIMEFRAME_PRESETS`): `daily` is HTF `1D`, ITF 60, LTF 15; `hourly` is HTF 60, ITF 15,
LTF 5. The aggregator today buckets by `floor(time / tf) * tf` in UTC with a fixed per-timeframe minute offset
(`src/backtest/aggregator.js`; the rule is described under "Alignment rule" in `docs/backtest-data.md`).

| Timeframe | Rule | Note |
|---|---|---|
| 5, 15, 60 minutes | UTC-epoch buckets work unchanged | CT is a whole number of hours from UTC (-6 in winter, -5 in summer), so a bucket edge on a CT hour is also a UTC hour edge. The 16:00 CT close and 17:00 CT open fall on bucket edges in both seasons |
| `1D` | Bucket by **trade date**, not by a fixed offset | A fixed offset cannot work: 17:00 CT is 23:00 UTC in winter and 22:00 UTC in summer, so the offset changes twice a year. The existing `barOffsetsMinutes[1440]` is one number per venue |
| Bars across the maintenance break | A 60-minute bar never spans 16:00 to 17:00 CT | There are no minutes in the break, so the 15:00 CT bar is the last one of the session; a daily bar has 23 hourly bars |
| Half-hour edges | Not an issue for these presets | They matter only for an RTH variant that starts at 08:30 CT: the 60-minute bar would be built from 08:30, not from the hour. An RTH variant needs a session-anchored bucket |

- **Minutes without a trade.** The source prints no record for a minute with no trade
  (https://databento.com/docs/schemas-and-data-formats/ohlcv). Overnight gold and the deferred contracts have many
  such minutes. The aggregator already emits a bucket with some minutes missing as `incomplete: true` and never
  invents a bar. Design rule: an incomplete bucket **inside** a session is normal and is not a data gap; the replay
  needs the session calendar (section 5) to tell "no trade" from "missing data". Without it every thin bucket looks
  like a data gap. How the engine treats `incomplete` bars must be checked before any run.
- **Lookahead.** Unchanged: a bar is visible only after its last minute has closed. The daily bar is visible at 16:00
  CT, not at the next open.
- **Weekly and monthly presets** (`1W`, `1M`) are out of scope: the issue asks for `daily` and `hourly`.

## 4. Front month, roll and back-adjustment

**Front month.** The traded contract is the one with the highest volume (or open interest) at the previous session's
end. ES and NQ list quarterly contracts (March, June, September, December); gold lists more months. **To verify** on
the CME contract pages (the ES, NQ pages timed out on 2026-12-07; the GC page was read): listing cycles, last-trading
day and settlement type for each. Known from the GC page: trading terminates at 12:30 CT on the third last business day
of the contract month.

| Rule | How | For | Against |
|---|---|---|---|
| **Volume roll (recommended)** | Switch when the next contract's previous-day volume passes the current one's. Databento builds this as `ES.v.0` (previous day's volume), `.n.0` is open interest, `.c.0` is the calendar rank (https://databento.com/docs/standards-and-conventions/symbology) | Follows liquidity; the held contract is the one a trader would use; no hand-kept expiry table | The switch date depends on data, so it must be computed from `statistics` and written to the run's manifest |
| Open-interest roll | Same, with open interest | Smoother than volume, OI is slower to move | A day later than volume; no better on fills |
| Fixed calendar roll | A set number of days before expiry (for example 8 trading days) | Simple, reproducible, no extra data | Rolls when the old contract is still the liquid one, or after the liquidity moved, depending on the year; gold needs its own day count because it is deliverable |

- A roll never happens inside a session or while a position is open without a **roll order**: close on the old
  contract, open the same size on the new one, cost counted (two commissions plus the spread). Same rule as #402.
- **Refuse a contract inside its last N trading days.** N is a parameter recorded in the manifest. Proposed default
  (a design choice, untested): 5 trading days. For ES and NQ, count back from the last trading day; they are
  quarterly index futures believed to be cash-settled (**to verify** on the CME specification pages, which timed out
  on 2026-12-07). For GC count back from **first notice day**, not the last trading day: gold futures are physically
  delivered (**to verify**; the GC page read on 2026-12-07 gives only the last trading day, 12:30 CT on the third last
  business day of the contract month), and a trader leaves before the notice period. GC trades most in the
  bi-monthly cycle, so a volume rule skips the thin months by itself.
- **Back-adjustment for zones; the held contract for fills.** One rule, stated as of time `t`:
  - **The engine's basis is the currently held contract, unadjusted.** The engine at time `t` reads the held contract's
    bars as they traded. A bar or a zone created at time `z` is read at time `t` shifted by the sum of the roll
    differences `d` of only those rolls dated after `z` and on or before `t`. A zone detected after roll 1 therefore
    gets no `d1`. A roll dated after `t` is never applied, so there is no lookahead.
  - **Roll difference.** `d = close_new - close_old`, the 1-minute closes of the new and old contract at the last minute
    of the roll-decision session in which both traded (fall back to the last earlier minute in which both did). Not
    the settlement: it keeps the formula inside the 1-minute files the runner already loads.
  - **Worked example (made-up numbers).** Contract A trades at 100.00; a zone sits at 98.00 to 99.00. At the roll, B
    closes at 101.50 where A closes at 100.00, so `d = +1.50`. From the next session the zone reads 99.50 to 100.50 and
    B trades at 101.50: the zone's top edge is still 1.00 below the price, as it was before the roll. An order placed from that
    zone is placed at its B price, 99.50, which is B's real tick-grid price, because `d` is a difference of two
    tick-grid prices and so is itself on the grid.
  - **Two rolls (made-up numbers).** Contracts A, B, C; roll 1 (A to B) on date R1 with `d1 = +1.50`; roll 2 (B to C)
    on date R2 with `d2 = -0.50`. Zone Z1 is detected on A before R1 at 98.00 to 99.00. Zone Z2 is detected on B
    between R1 and R2 at 110.00 to 111.00. After R1, the engine reads Z1 at 99.50 to 100.50 and Z2 at 110.00 to 111.00.
    After R2, it reads Z1 at 99.00 to 100.00 (shift `d1 + d2 = +1.00`) and Z2 at 109.50 to 110.50 (shift `d2` only).
    A long entry at each zone's top (proximal) edge, placed after R2 on C, is at 100.00 for Z1 (its original 99.00
    plus `d1 + d2 = +1.00`) and at 110.50 for Z2 (its original 111.00 plus `d2 = -0.50`). The bottom (distal) edges on C are 99.00 for Z1 (98.00 plus `d1 + d2`) and 109.50 for Z2 (110.00 plus `d2`); a
    long stop sits beyond them. All of these are prices on C. Nothing
    dated after `t` is used: at a time between R1 and R2, `d2` does not exist yet.
  - **Open positions and resting orders across a roll.** The roll is decided at the close of a session and takes effect
    at the next open: close the old contract and open the same size on the new one at the open, count both commissions
    and the spread, and re-place every protective stop and resting order at its old price plus `d`. A position is never
    left on a contract that is about to be refused.
  - **Roll decision (volume rule).** Roll when the next contract's volume in the session just ended exceeds the held
    contract's. Once rolled, never roll back (this is the hysteresis; without it two contracts of similar volume flip
    daily). The decision uses only volume known at the session close.
  - **Forced roll.** If the held contract reaches the N-day refusal window and the volume rule has not fired, the roll
    is decided at that session's close and takes effect at the next open anyway (one outcome, never a stop of the run).
    The refusal check is made against the session in which the roll was decided, so the forced roll is never itself
    refused.
  - **Tick check.** Tick size and point value come from the `definition` record. Before any run, they must equal CME's
    specification, checked once by hand and recorded in the manifest; a mismatch stops the run. The specification
    pages, all **to verify** (the ES and NQ pages timed out on 2026-12-07): ES
    https://www.cmegroup.com/markets/equities/sp/e-mini-sandp500.contractSpecs.html, NQ
    https://www.cmegroup.com/markets/equities/nasdaq/nasdaq-100.contractSpecs.html, GC
    https://www.cmegroup.com/markets/metals/precious/gold.contractSpecs.html. If a page cannot be read, the run does
    not start.
  - **Rounding to the tick.** Every order price is rounded to the tick from the `definition` record, in one direction
    per order type, the conservative side, which never lowers the assumed risk or raises the assumed reward. Long entry limit: ceiling. Short entry limit: floor.
    Long stop: floor. Short stop: ceiling. Long target: floor. Short target: ceiling. There is no "nearest tick". With
    the default difference adjustment, `d` is already on the grid, so rounding changes nothing; it matters for the
    ratio-adjusted sensitivity run.
  - **Difference versus ratio.** Difference adjustment keeps every bar's range in real points, so ATR-based strength and
    zone width are unchanged. Over a long history it can make early prices negative and it changes percent returns;
    ratio adjustment avoids both and is the sensitivity run, not the default. FirstRate sells three versions of its
    continuous series (see the quote) and Portara's page (https://www.portaracqg.com/) lists zero, back, forward and ratio
    adjustment for continuous daily series; Databento sells unadjusted data, so the repo builds the adjustment itself.
- **Relation to #402.** Issue #402 designs the same split (a back-adjusted continuous series for zones, the traded
  contract for fills, a roll rule, a refusal near expiry) for Deribit's dated BTC futures. The two should share one
  roll module and one "contract map" file (contract, first day held, last day held, adjustment): the venue differs, the
  mechanism does not. Differences: CME products settle in US dollars (linear), have a per-contract commission, and
  trade on a calendar with holidays; Deribit dated futures are inverse and settle in BTC. #402 is open at the time of
  writing, so this PR does not rely on any of its code or conclusions.

## 5. Holidays and early closes

- CME publishes a holiday calendar. On many US holidays Globex does not close: equity-index and metals products run an
  **abbreviated session**, and the trade date of that session follows CME's calendar, not the "date the session ends"
  rule of section 2. **To verify** on CME's holiday calendar: how a Monday-holiday weekend is dated and which products
  close outright. The table is not reproduced here because it changes each year and the CME pages were not all
  readable.
- Design rule: the session model reads a versioned file, `data/cme/calendar-<year>.json` (gitignored), built by a new
  script `scripts/data/build-cme-calendar.js` from CME's published calendar, https://www.cmegroup.com/trading-hours.html
  (**to verify**: the page timed out on 2026-12-07, so its holiday section was not read). If that page cannot be
  fetched, the script exits non-zero and writes no file. One entry per trade date and product
  family: `trade_date`, `session_open_utc`, `session_close_utc`, `closed` (true or false), `early_close` (true or
  false), `halts` (a list of `[start_utc, end_utc]` pairs for halts inside a session). The calendar is the single
  source for the trade date, the daily bucket and the expected minutes; section 2's rule is only the default for a
  date the calendar marks as a normal session.
- ES and NQ may have a short halt inside the session (a price-limit or scheduled halt; **to verify** on CME's
  equity-index pages). If one exists it is a `halts` entry, and its minutes are expected-missing, not a data gap.
- A **closed day** has no bars and no daily candle. An **early close** or abbreviated session gives a shorter daily
  candle that closes at that earlier time, which is still "the exchange session close". A shorter daily bar is not an
  error.
- The run refuses to start if a date in its range is missing from the calendar, so a missing holiday is not silently
  treated as 23 hours of missing data.
- The minimum check to run first: count 1-minute bars per trade date against the calendar's expected session length
  and list every date outside it. That list is the data-quality report to read before any result.

## 6. Contract and cost facts the broker needs (to verify)

ES, NQ and GC are linear dollar contracts. Tick sizes and point values must come from each contract's definition
record (Databento `definition`) and be checked against CME's specification (the three pages are listed under "Tick check" in section 4), not typed from
memory. The simulated broker
already supports linear contracts, but its fees are a fraction of notional (`makerFee`, `takerFee`,
`src/backtest/simbroker.js`); futures commissions are a fixed amount per contract per side, so a per-contract fee mode
is new work (section 7).

## 7. What would have to change in the code (not changed here)

| File and function | Today | Needed |
|---|---|---|
| `src/backtest/barstore.js` (`loadBars`) and a new `scripts/data/fetch-<vendor>-history.js` | Reads the Deribit fetcher's monthly CSVs and manifest | A fetcher that writes the same CSV and manifest per contract, plus a contract-map file; no code path for DBN |
| `src/backtest/aggregator.js` (`Aggregator`, `offsets`) | UTC buckets with a fixed minute offset per timeframe | A trade-date `1D` bucket driven by a session calendar; incomplete-bucket handling inside a session |
| `src/backtest/historicalconnector.js` (`VENUES`, `barOffsetsMinutes`) | One venue: Deribit, inverse BTC-PERPETUAL | A `cme` venue with instruments (tick, contract size, linear, USD) and the session calendar |
| `src/backtest/instruments.js` (`validateSpec`) | Name must match `-PERPETUAL`; fixed currency rules | Accept dated contract names; carry expiry and point value |
| `src/backtest/runner.js` (`warmupStart`) | Warm-up in calendar days with the venue offset | Warm-up counted in trade dates, so weekends and holidays do not shorten it |
| `src/backtest/report.js` (line 397), `baselines.js` (line 981), `walkforward.js` (line 215), `src/strategies/carry.js` and `tsmom.js` (`barOffsetsMinutes[1440]`) | One daily offset per venue | Use the trade-date function; carry (funding) has no futures meaning and must be refused |
| `src/backtest/simbroker.js` | Fees as a fraction of notional | Per-contract commission option; roll orders |
| `scripts/backtest/run.js` | `startingEquityBTC`, `instrument`, `venue` | Start equity in USD for the linear spec; `venue: cme`; contract-map input; roll parameters in the normalised config and its hash |
| `src/backtest/holdout.js`, `eval/holdout.json` | One global boundary, 2025-12-01, for every instrument | A boundary per instrument (or per venue), so futures data after 2025-12-01 can be used for research until the owner sets the futures boundary; the BTC boundary must not move |
| New `scripts/data/build-cme-calendar.js` | none | Builds `data/cme/calendar-<year>.json` (fields in section 5) from CME's published calendar, https://www.cmegroup.com/trading-hours.html (to verify) |
| A new roll module | none | Volume and calendar rolls, back-adjustment, roll orders; shared with #402 |

Each change needs its own tests and its own PR; this document is the design for them, not their approval. The BTC
results, the frozen forward test (`src/forward/`, `scripts/forward/`) and the evaluator are not touched by any of it.
