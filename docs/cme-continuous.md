# CME continuous series, held-contract fills, roll costs and fees (issue #424 part 424b, issue #436)

`src/backtest/cmecontinuous.js` joins three merged pieces for ES, NQ and GC: the roll schedule
(`cmerolls.js`, [cme-sessions.md](cme-sessions.md)), the generic back-adjuster (`backadjust.js`,
[dated-futures.md](dated-futures.md); reused, not rewritten) and the contract facts and fees (`cmecontracts.js`). Pure
code: no data is read and nothing touches the network. The tests use small synthetic fixtures. The opening gap and
first-hour setups are part 424c; wiring this series into the run path belongs to #410 and later work.

## What each price is for

| Use | Prices | Why |
|---|---|---|
| Zone detection | adjusted `open`..`close` | one continuous level; a roll leaves no jump |
| Fills, stops, costs | raw `rawOpen`..`rawClose` of `contract[i]` | the held contract's own prices |

An adjusted price is the old contract's level shifted by the sum of the roll gaps, so it can sit off the tick grid and
can in principle fall to zero or below. It is never rounded to the grid and never compared with it (the rule of #432);
only raw prices are checked against the tick. `heldBar(series, i)` returns both views of one bar.

## Build the series

```js
const {definitionToContract, continuousSeries, heldBar, rollFills} = require('./src/backtest/cmecontinuous');
const {frontMonthSchedule} = require('./src/backtest/cmerolls');

const schedule = frontMonthSchedule({tradeDates, volumes, contracts});   // cmerolls.js
const series = continuousSeries({minuteBars: {ESH4: [...], ESM4: [...]}, schedule});
const bar = heldBar(series, 10);   // {time, contract, offset, raw: {...}, adjusted: {...}}
```

- A roll lands at the open of the effective trade date's session (`sessionBounds(date).openMs`, Sunday 17:00 CT for a
  Monday). The decision used only the volume of the session that had ended.
- `backadjust.js` takes the gap on the last minute before the roll that both contracts have a bar. Across a weekend
  that is about 49 hours back, so `maxLookbackBars` defaults to 7200 minutes (5 days) here, not the 60 of the generic
  default. A roll with no shared minute in that span refuses (`NO_REFERENCE`). With `settlements` (the run path
  always passes them), the gap is the final settlement spread instead; see "The roll reference" below.
- No look-ahead: the offset of a bar depends only on rolls at or before it, and a roll's gap only on bars before it. A
  test changes every bar at and after a roll and checks the earlier bars and the gap do not move.
- The last 5 trade dates of a contract are never held (`cmerolls.js`; GC counts from first notice day). A forced roll
  into a contract that is itself that close refuses with `ExpiryError`.
- The start (no `initial`): the first held contract is the volume leader of the first loaded trade date among the
  contracts with at least 5 trade dates left, so a leader in its last days is skipped and the series starts on the next
  listed contract (issue #560). It reads that one date's volume, known only at that session's close: a one-session
  look-ahead on the choice of the start contract alone (no earlier session is loaded), and every later roll uses
  prior-close volume only. "Trade dates left" counts the dates after the start date. It agrees with the roll
  rule: the series can then hold the start contract until the first roll. If no contract with volume qualifies, the
  start refuses with `CONTRACT_EXPIRING`. Research-window check: run through the guard (before 2025-12-01, no approval
  id); the result is kept privately (Databento licence).
- The futures holdout (outside the holdout command's one open read, issue #441, which may reach the end of its
  logged range): `toMs` defaults to and may not pass 2025-12-01 00:00 UTC, and any input bar at or after it
  refuses (`HOLDOUT`). The read guard for the data files is the data part's (#423).

## The roll reference: the final settlement spread (issue #555)

Coordinator ruling of 2026-12-08 (pre-freeze), after the check of #547: for ES, NQ and GC the gap of each roll is the
FINAL settlement spread of the trade date the roll was decided in (`decisionDate` of the schedule), old contract minus
new contract. `continuousSeries({..., settlements, root})` applies it (`src/backtest/cmesettleref.js`); the run path
(`futuresrun.js` `loadSeries`) reads the settlements through the guard and always passes them.

- **Fallback.** When either contract has no final settlement (stat_flags bit 0) for that trade date, the roll keeps the
  minute rule above. Every fallback is counted: `series.rollReference` holds the rule, the root, the assumed
  publication time, the number of rolls, how many used the spread and how many fell back (with their dates and the
  contract that lacked a settlement), and the run manifest copies it to `futures.roll_reference`. The fallback count of
  the research window is kept privately (Databento licence).
- **What else changes.** Only the gap, so only the offset and the adjusted prices after the roll. The applied roll
  keeps its reference minute and both reference closes, and also records `minuteGap` and `gapSource: 'given'`. Fills
  at a roll are unchanged: the run fills at the next open (`rollOpens`), and `rollFills` prices on the reference closes.
- **The join.** The spread is taken at settlement time, not on the last minute before the roll. Whatever the two
  contracts' basis moved between the settlement and that last minute now shows as a small step in the adjusted series
  at the join (the minute rule left only the new contract's own move there). The series stays causal; the step is a
  known limitation of a settlement-based reference.
- **Publication time: an assumption.** The converted `settlements.csv` has no publication time, and the dataset does
  not change, so a settlement is taken as published at a fixed US Central time on its trade date: **GC 12:35 CT, ES and
  NQ 15:30 CT** (`PUBLISHED_AT_CT`, daylight-saving aware). The value used is the dataset's final-flag settlement; the
  assumption is that it equals the price published at that time. The check behind it (results kept privately,
  Databento licence) is described in
  [research/cme-calendar-check.md](research/cme-calendar-check.md), "Roll reference: the settlement rule". It cannot be
  checked on holdout rolls before they are read; [futures-holdout.md](futures-holdout.md) plans that check after the
  read.
- **Causality.** A settlement whose assumed publication time is at or after the roll (the new session's open, where
  the roll fills) is refused (`SETTLEMENT_AFTER_FILL`). With the fixed times above every roll passes: the earliest roll
  is the 17:00 CT open on the decision date's evening. A fallback roll uses no settlement and is not checked.
- **Holdout.** A settlement row dated on or after the series' ceiling (2025-12-01, or inside the holdout read the end of
  its range) is refused (`HOLDOUT`).
- **BTC** dated rolls (`dateddata.js`) do not use this: a roll with no given `gap` keeps the minute rule and the same
  record as before.

## Definition rows to contract facts

`definitionToContract(row)` takes a row of #423's `definitions.csv` (`symbol`, `tickSize`, `pointValue`,
`unitOfMeasure`, `currency`) and returns `{symbol, tickSize, tickValue}` for `cmecontracts.js`, with
`tickValue = tickSize * pointValue`. `pointValue` is Databento's `unit_of_measure_qty`, which means dollars per point
only for the unit that goes with the product, so the row refuses unless `unitOfMeasure` is `IPNT` (ES, NQ) or `TRYOZ`
(GC) and the currency is USD. The codes are the ones Databento's public worked example for its definition schema
shows (`ESU6 IPNT`, `GCZ6 TRYOZ`,
<https://databento.com/docs/examples/instrument-definitions/contract-notional>); issue #435 checked them against the
definition rows (method in [research/cme-calendar-check.md](research/cme-calendar-check.md), result kept privately,
Databento licence). The `OZT` first assumed would have refused a gold row. A different code refuses until someone changes
`UNIT_OF_MEASURE` on evidence. The result then passes `assertFacts`, so a tick or point value that disagrees with the
specification refuses too.

## Roll cost

`rollFills({roll, side, qty, facts, slippageTicks})` takes one entry of `series.rolls` and prices the two fills that
keep a position through it:

- close the old contract at its raw close on the reference minute, open the same side and size on the new contract at
  its raw close on that minute;
- each leg moves against the trader by `slippageTicks` ticks and is charged the per-side fee for the root;
- cost = fees + slippage = `2 * qty * (perSideFee + slippageTicks * tickValue)`. `slippageTicks` has no default: the
  caller states it.

The difference between the two raw prices is not a cost. The close realises the old contract's result, the reopen
starts the new contract at its own price, and the adjusted series, shifted by that gap, stays continuous. Legs are on
raw prices, so they are on the tick grid when the slippage is a whole number of ticks.

Assumptions to know before reading a cost:

- **Fill time.** Both legs are priced at the raw close of the reference minute, the last minute before the new session
  opens that both contracts have a bar (for a Sunday-open roll, Friday 15:59 CT; about 49 hours before the open). A real
  roll trades after the open, so the realised cost can differ, and the weekend gap risk on the rolled position is not
  charged as slippage. This is a simplification, stated, not measured.
- **Two outright legs** are the conservative model. Rolling as a calendar spread is often cheaper in practice; it is not
  modelled.
- **The gap** of the adjusted series is the final settlement spread (above); the two legs of a roll cost are still
  priced on the reference minute's closes.
- `facts` must match the roll's root: a symbol of another root, or a tick or tick value that is not the root's
  specification, refuses (`RangeError`).

## Run the tests

```bash
npm ci
npx jest __tests__/backtest.cmecontinuous.unit.test.js __tests__/backtest.cme.unit.test.js \
  __tests__/backtest.cmesettleref.unit.test.js
```

## Refusals

| Code or error | Cause | What to do |
|---|---|---|
| `HOLDOUT` | `toMs` or an input bar is at or after 2025-12-01 00:00 UTC | Cut the range; the holdout is never read here |
| `BAD_BARS` | a bar has no finite `time` | Fix the converter output |
| `BAD_SCHEDULE` | the schedule is not a `frontMonthSchedule` result, or a bars entry is not an array | Pass the real inputs |
| `UNIT_REFUSED` | `unitOfMeasure` is not `IPNT` (ES, NQ) or `TRYOZ` (GC) | Check the real `definitions.csv`; change `UNIT_OF_MEASURE` only on that evidence |
| `CURRENCY_REFUSED` | the definition's currency is not USD | Check the definition |
| `BAD_DEFINITION` | a tick or point value is not a positive decimal | Check the definition |
| `NO_REFERENCE` (`BackAdjustError`) | the two contracts share no minute within `maxLookbackBars` before a roll | Fetch the missing bars; raise `maxLookbackBars` only on evidence of a long closure |
| `NO_DATA_AFTER_ROLL` (`BackAdjustError`) | the new contract has no bar at or after its roll | Fetch the missing bars |
| `SETTLEMENT_AFTER_FILL` (`SettleRefError`) | a settlement used is assumed published at or after its roll | Do not move the time to pass; stop and raise it on #555 (the rule needs a new ruling) |
| `HOLDOUT` (`SettleRefError`) | a settlement row is dated on or after the series' ceiling | Read settlements through `loadFuturesSettlements` |
| `BAD_SETTLEMENTS`, `BAD_ROOT` (`SettleRefError`) | a malformed settlement row, a final settlement that is not a positive number, two final settlements for one contract and date, or no root (or no publication time for it) | Fix the input |
| `ExpiryError` (`CONTRACT_EXPIRING`, `NO_NEXT_CONTRACT`, `NO_EXPIRY_DATE`) | from the schedule: the next contract, or every contract with volume on the first date, is in its last 5 trade dates, or none is listed | Fix the contract list or dates |
| `FactsError` (`NO_FEE`, `BAD_FEE`, `MISMATCH`) | a fee entry is missing, null or not a number of 0 or more; a definition disagrees with the specification | Fix the table or the definition |

## Fees

`FEES` in `cmecontracts.js` holds, per root and per side per contract, the CME exchange fee for a non-member, the NFA
fee, a broker commission and a clearing fee. All were read on 2026-12-08 from one public page, the commission table of
a retail futures broker (https://www.discounttrading.com/commission-rates.html), standard-size contracts, no exchange
membership:

| Root | Exchange | NFA | Broker | Clearing | Per side |
|---|---|---|---|---|---|
| ES | 1.38 | 0.01 | 0.49 | 0.40 | 2.28 |
| NQ | 1.38 | 0.01 | 0.49 | 0.40 | 2.28 |
| GC | 1.65 | 0.01 | 0.49 | 0.40 | 2.55 |

- The broker figure is that page's 0 to 2,999 contracts a month tier. The clearing fee depends on the trading platform;
  the page lists 0.05 to 0.40 per side, and the table takes the top, 0.40, so the modelled cost is not a floor. Not
  included: exchange market-data fees and any other platform fee.
- The page's own conditions: its schedule is for accounts opened after 25 March 2026 and for self-directed online
  traders, and it says it was believed current as of 10/09/2026.
- CME's own fee page and schedule PDF answered HTTP 403 to a plain request on 2026-12-08, so the exchange fees are
  from this secondary source. `verified` stays false until someone compares them with CME's schedule and NFA's fee page.
- Cross-check: Interactive Brokers' public futures page
  (https://www.interactivebrokers.com/en/pricing/commissions-futures.php), read the same day with a browser user agent
  (it answers 403 to some clients), has the worked example "1 ES Futures Contract = IBKR Execution Fee USD 0.85 +
  Exchange Fee USD 1.38", so it agrees on the ES exchange fee, and its commission is the dearer 0.85. A run that wants
  that broker passes its own table to `rollFills`.
- The broker commission and the clearing figure are assumptions stated here, not CME figures. Fees change; the date
  read is in each row.
