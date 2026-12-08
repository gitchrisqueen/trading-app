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
  default. A roll with no shared minute in that span refuses (`NO_REFERENCE`).
- No look-ahead: the offset of a bar depends only on rolls at or before it, and a roll's gap only on bars before it. A
  test changes every bar at and after a roll and checks the earlier bars and the gap do not move.
- The last 5 trade dates of a contract are never held (`cmerolls.js`; GC counts from first notice day). A forced roll
  into a contract that is itself that close refuses with `ExpiryError`.
- The futures holdout: `toMs` defaults to and may not pass 2025-12-01 00:00 UTC, and any input bar at or after it
  refuses (`HOLDOUT`). The read guard for the data files is the data part's (#423).

## Definition rows to contract facts

`definitionToContract(row)` takes a row of #423's `definitions.csv` (`symbol`, `tickSize`, `pointValue`,
`unitOfMeasure`, `currency`) and returns `{symbol, tickSize, tickValue}` for `cmecontracts.js`, with
`tickValue = tickSize * pointValue`. `pointValue` is Databento's `unit_of_measure_qty`, which means dollars per point
only for the unit that goes with the product, so the row refuses unless `unitOfMeasure` is `IPNT` (ES, NQ) or `OZT`
(GC) and the currency is USD. Both unit codes are the expected Databento values and are **to verify** against the
first real `definitions.csv`; a different code refuses until someone changes `UNIT_OF_MEASURE` on evidence. The result
then passes `assertFacts`, so a tick or point value that disagrees with the specification refuses too.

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

## Fees

`FEES` in `cmecontracts.js` holds, per root and per side per contract, the CME exchange fee for a non-member, the NFA
fee and a broker commission. All were read on 2026-12-08 from one public page, the commission table of a retail
futures broker (https://www.discounttrading.com/commission-rates.html), standard-size contracts, no exchange
membership:

| Root | Exchange | NFA | Broker | Per side |
|---|---|---|---|---|
| ES | 1.38 | 0.01 | 0.49 | 1.88 |
| NQ | 1.38 | 0.01 | 0.49 | 1.88 |
| GC | 1.65 | 0.01 | 0.49 | 2.15 |

- CME's own fee page and schedule PDF answered HTTP 403 to a plain request on 2026-12-08, so the exchange fees are
  from this secondary source. `verified` stays false until someone compares them with CME's schedule.
- One cross-check was made the same day: Interactive Brokers' public futures page
  (https://www.interactivebrokers.com/en/pricing/commissions-futures.php) shows an ES exchange fee of 1.38. It shows
  a commission of 0.85 per contract up to 1,000 contracts a month; the table above uses the lower 0.49 of the first
  source. A run that wants the dearer broker passes its own table to `rollFills`.
- The broker commission is an assumption stated here, not a CME figure. Fees change; the date read is in each row.
