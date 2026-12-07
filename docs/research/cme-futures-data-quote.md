# CME futures data: what to buy for ES, NQ and GC, and what it costs (issue #403)

Research only. Nothing was bought, no account was made, and no data was downloaded. Every price below was read from
a public page on **2026-12-07** (the URL is beside it). Anything marked **estimate** is arithmetic from the stated
assumptions, not a quote. A price that needs an account or a quote request is said to need one.

Why this exists: every supply/demand result so far was on BTC-PERPETUAL. The method this repo implements was
reportedly taught on equity-index and metals futures (ES, NQ, gold). Issue #403 asks whether the `daily` and
`hourly` presets behave differently there. CME data is paid, so the owner decides before anything is bought.

## 1. What the runner needs

| Need | Value | Why | Source in this repo |
|---|---|---|---|
| Bar schema | 1-minute OHLCV, UTC timestamps, one row per minute that had trades | The aggregator builds every timeframe from 1-minute bars: `daily` is `1D` / 60 / 15 minutes, `hourly` is 60 / 15 / 5 | `src/engine/market.js` (`TIMEFRAME_PRESETS`), `docs/backtest-data.md` |
| Contracts | Every outright futures contract (not spreads) that was front month, plus the next contract for the days around each roll | Zones are detected on a back-adjusted series; fills are priced on the contract actually held (design in `futures-session-model.md`) | #402 scope, same split |
| Definitions | Instrument metadata per contract: raw symbol, expiry, tick size, contract size, currency | Roll dates, tick rounding, point value | n/a (new) |
| Statistics | Daily settlement price, cleared volume, open interest | Needed only for a volume-, open-interest- or settlement-based roll rule, and to check the 1-minute close against the official settlement | n/a (new) |
| Warm-up | 93 days before the first replayed day (the `daily` preset keeps 93 / 31 / 3 days of HTF / ITF / LTF history) | The engine asks for that history at start | `HISTORY_DAYS_DEFAULT` in `src/engine/market.js` |
| Format | Anything a script can turn into the repo's 1-minute CSV (`time_ms,open,high,low,close,volume`) | `loadBars` reads only that CSV plus a manifest with sha256 per file | `docs/backtest-data.md` |

## 2. Date range

- **Recommended: replay from 2019-05-01, so buy from 2018-12-01 to the day of purchase** (about 8 years).
  The BTC research period starts at 2019-05-01 08:00 UTC and the last BTC test window ends at 2025-11-01
  (`docs/go-no-go/preregistration.md`, section 3). Using the same replay start makes the BTC and futures results cover
  the same years (2020 crash, 2022 rate cycle, 2024 to 2026), so any difference is the market, not the sample. The
  extra five months before 2019-05-01 are the warm-up: the `daily` preset keeps 93 days of daily history
  (`HISTORY_DAYS_DEFAULT`, `src/engine/market.js`), so data must start at least 93 days, about 2019-01-27, before the
  first replayed day. The purchase must include the contract that was front month on 2018-12-01 and the one after it.
- The BTC holdout starts 2025-12-01 and is spent for BTC (`eval/holdout.json`). For futures it is a different
  question: question 3 of #403 wants a new pre-registered test after a boundary **the owner sets**. So buy through
  today, and the owner picks the boundary before anyone looks at data after it. The existing holdout guard blocks
  reads after 2025-12-01 for every instrument (see the session model, section 7), so the guard must be made
  per-instrument first.
- **CME history goes back much further.** Databento's GLBX.MDP3 starts June 2010
  (https://databento.com/docs/venues-and-datasets/glbx-mdp3). FirstRate continuous series start 2008-01-02 (ES, NQ)
  and 2008-01-31 (GC) (https://firstratedata.com/b/29/futures-most-active). Portara says intraday history is available
  from 1987 (https://www.portaracqg.com/). A longer range adds the 2008 crash and the 2010 to 2018 low-volatility
  years, at roughly 2.2 times the data volume (16.5 years against 7.6, arithmetic). It is a choice for the owner, not
  needed for the first answer.

## 3. Databento (GLBX.MDP3)

| Item | What the public pages say | Source |
|---|---|---|
| Dataset | CME Globex MDP 3.0, futures and options on futures, from June 2010; 16+ years of history | https://databento.com/docs/venues-and-datasets/glbx-mdp3, https://databento.com/catalog/cme/GLBX.MDP3 |
| Schemas | `ohlcv-1m` (also `-1s`, `-1h`, `-1d`), `definition`, `statistics` (settlement, cleared volume, open interest) | https://databento.com/docs/schemas-and-data-formats/ohlcv, https://databento.com/docs/venues-and-datasets/glbx-mdp3 |
| Bar behaviour | Built from trades. No trade in a minute means no record. `ohlcv-1d` uses UTC dates, not the exchange session, so build daily bars from 1-minute bars | https://databento.com/docs/schemas-and-data-formats/ohlcv |
| Symbology | `ES.FUT` for all contracts (spreads included); continuous `ES.c.0` (calendar), `ES.n.0` (open interest), `ES.v.0` (volume), all **unadjusted** | https://databento.com/docs/standards-and-conventions/symbology |
| Formats | DBN, CSV, JSON; CSV and JSON are billed at the smaller binary size | https://databento.com/docs/faqs/usage-pricing-and-data-credits |
| Usage-based price | Historical data is billed in dollars per GB of uncompressed binary data, no subscription. The futures page says CME history is "from $0.50/GB" (the lowest rate across schemas, not the `ohlcv-1m` rate; https://databento.com/futures, read 2026-12-07); the per-schema rates sit behind the portal (Browse, dataset page, Data request) or `metadata.get_cost`, which needs an API key and so an account | https://databento.com/docs/faqs/usage-pricing-and-data-credits, https://databento.com/docs/api-reference-historical/metadata/metadata-get-cost |
| Free credit | $125 for a new account, valid 6 months, usable on historical data | https://databento.com/docs/faqs/usage-pricing-and-data-credits |
| Standard plan | **$199 per month**, monthly term, "No license fees"; lists 16+ years of L0 data (OHLCV, definitions, statistics) as included | https://databento.com/catalog/cme/GLBX.MDP3 |
| Higher plans | Plus $1,750 per month and Unlimited $4,500 per month, both annual contracts | same page |
| Batch re-download | A batch request is billed once and can be downloaded again for 30 days at no charge | https://databento.com/docs/faqs/usage-pricing-and-data-credits |

Not found in public pages: the dollars-per-GB rate for `ohlcv-1m` on GLBX.MDP3. A search summary of the API docs
showed sample rates of 280 dollars per GB for `ohlcv-1m`, but the sample did not name its dataset, so it is not used
as a price. The Standard plan was announced at $179 per month
(https://databento.com/blog/introducing-new-cme-pricing-plans, 2025-04-16); the $199 figure is the one on the
catalog page read today, so use that.

**Size and cost estimate (estimate, not a quote).** A 1-minute bar record is about 56 bytes (estimate from the OHLCV
field list). Globex trades 23 hours on a weekday, so at most 1,380 bars a day and about 255 weekdays a year, which is
about 352,000 bars or 20 MB a year for one contract series.

| Range | One series | ES + NQ + GC front series only | With the next contract around each roll (about 2 times) |
|---|---|---|---|
| 2018-12-01 to 2026-12-04 (8.0 years; the arithmetic below uses 7.6 for the replay span, so treat the sizes as 5 percent low) | at most 0.15 GB | at most 0.45 GB | at most 0.9 GB |
| 2010-06-06 to 2026-12-04 (16.5 years) | at most 0.33 GB | at most 1.0 GB | at most 2.0 GB |

Gold trades fewer minutes overnight, so its real size is smaller. Definitions and statistics add a small amount (a few
thousand contract records, one row per contract per day), to be priced with `get_cost`.

Cost = rate x size, and the `ohlcv-1m` rate is not public. Two illustrations (estimates, not quotes): at the
"from $0.50/GB" lowest rate the 1 GB case costs about $0.50; at an assumed 100 dollars per GB (not a published
figure) it costs about $100. The **Standard plan for one month at $199** caps the spend: it lists the same L0 history as
included, it is a monthly term, and the owner can cancel after a month. The usage-based route is cheaper whenever
rate x size is under $199, and the $125 credit covers it whenever rate x size is under $125 (for 1 GB, a rate under
about $125 per GB). The exact figure is one free
`get_cost` call after sign-up, so the owner (or a person he names) should run that call before paying anything.

**Licence.** The pages say a licence is not required to access historical data, and that Standard includes personal use
on up to 2 devices. The full terms of use were not read. Redistribution of the raw data is not assumed to be allowed:
**keep it in the gitignored `data/` folder, never in the repo.** Plus is the plan that lists "external distribution".

## 4. Alternatives

| Provider | What you get | Price (public) | Format and notes | Licence and repo | Source |
|---|---|---|---|---|---|
| **FirstRate Data** | ES and NQ continuous from 2008-01-02, GC from 2008-01-31; per-contract files to the 2029 expiries; 1, 5, 30, 60-minute and daily bars; continuous in 3 versions (unadjusted, absolute-adjusted, ratio-adjusted) | One-off price is **not shown to an anonymous reader** (the checkout needs an account). Updates: $59.95 per month on the bundle page, $99.95 per year on the ES page; the two pages disagree. A number "2945" near the bundle is unlabelled and not used | Zipped CSV, timezone not stated on the page. Free 2-week sample for any ticker, no sign-up | Private use only; raw data may not be redistributed; derived charts and results may be published with credit. So not in a public repo | https://firstratedata.com/i/futures/ES, https://firstratedata.com/b/29/futures-most-active, https://firstratedata.com/about/license |
| **Kibot** | 1-minute continuous futures history from 2009. Individual contracts only in the "+ individual" packages | ES 1-minute full history **$110** (custom order). Top 10 continuous $220; Top 25 $330; all continuous $520; Top 10 continuous + individual contracts **$400**. NQ and GC prices are not listed and the page does not say which symbols are in Top 10 | One plain-text CSV per symbol, no header. Download access for one year from the last purchase; files are kept | Licence text not read (separate page). Treat as private use | https://www.kibot.com/buy.aspx |
| **Portara / CQG** | 1-minute data, continuous or per contract; history from 1987; timestamps in exchange or local time; RTH filters | **$330 per commodity** for full history, "on special: $220". Intraday history is sold in full, not by range. Three commodities: $990, or $660 on special. Updates are quoted, no figure | ASCII TXT / CSV, delivered by FTP | May publish results and charts derived from the data; no sharing outside the organisation (5 people); raw data must not be reconstructible from anything published. Not in a public repo | https://www.portaracqg.com/pricing/, https://www.portaracqg.com/license/ |
| **Norgate Data** | End-of-day only, with back-adjusted continuous contracts | $270 for 12 months, $148.50 for 6 months | No 1-minute bars, so it cannot feed the presets. Useful only to cross-check settlements | EULA not read | https://norgatedata.com/futurespackage.php |

CME's own page for contract specifications and trading hours timed out when read, so nothing below relies on it. The
hours quoted in the session design come from CME pages found by search and are cited there.

## 5. Options for the coordinator

Costs are the dollars the owner pays and the owner's own time. Agent time is not counted.

1. **Recommended: Databento, 2018-12-01 to today (replay from 2019-05-01), `ohlcv-1m` + `definition` + `statistics` for ES, NQ and GC, with a
   $199 ceiling.**
   - Cost: **$0 to $199**. Under the $125 new-account credit if the `ohlcv-1m` rate is below about $125 per GB
     for 1 GB (estimate; the rate is not public). Hard ceiling: Standard plan for one month, $199 (cancel after).
   - Owner time: about 30 minutes: create the account, run one `get_cost` call or read the Data request page, approve the
     number. The agent then fetches the data.
   - Why first: the only option that gives unadjusted per-contract bars, definitions and settlement statistics, which
     the roll and fill design needs, and the only one with a free exact quote.
   - Needs from the owner: that he sets the new test boundary (question 3).
2. **Kibot "Top 10 continuous + individual contracts", $400.**
   - Cost: $400, if ES, NQ and GC are among the Top 10 (not stated on the page; ask first). ES alone is $110.
   - Owner time: about 20 minutes plus one question to the vendor.
   - Weakness: roll rule and adjustment of the continuous series are not described in what was read, and there are no
     definitions or settlement statistics.
3. **Portara, three commodities at $330 each, $990 (or $660 on special).**
   - Cost: $660 to $990. Updates extra.
   - Owner time: about 30 minutes, a quote by email.
   - Strength: history from 1987, per-contract data, exchange-time timestamps and RTH filters. Weakness: price, and the
     history cannot be cut to a range.
4. **Do nothing now.**
   - Cost: $0. The BTC-only limitation stays recorded in the results report (addendum, same PR), and the forward test
     and #402 go on.

FirstRate is held out of the options only because its one-off price is not public. If the owner asks the checkout page
for the ES, NQ and GC price, it can replace option 2.

## 6. Notes for whoever fetches the data

- `ES.FUT` includes calendar spreads. Keep outright futures only, using the `instrument_class` of the `definition`
  record.
- Statistics can arrive more than once per date (preliminary, then final). Use the last record and its final flag, and do
  not convert `ts_ref` to a local time (https://databento.com/docs/venues-and-datasets/glbx-mdp3). The Friday session's
  settlement arrives on the Sunday.
- The `ohlcv-1m` page says `ts_event` is the inclusive start of the bar. Confirm that on a sample before building the
  CSV, because the repo's `time_ms` is the minute start.
- Kibot, FirstRate and Portara timestamps: the time zone is not stated on the pages read. Confirm it from a free sample
  before aligning with the Central-time session design.
- The account and its API key are the owner's to create. Store the key with the credential tool the owner's rules name,
  never in the repo, a log or a chat.

## 7. What does not change

- No purchase, subscription or sign-up happens under #403 without the owner's yes.
- No CME data goes into the repo. `data/` is gitignored (`.gitignore`, `/data/`).
- The BTC go/no-go holdout stays spent; futures need their own pre-registration.
