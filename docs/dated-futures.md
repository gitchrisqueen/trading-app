# Deribit dated BTC futures: contract rules (issue #402)

The strategy document targets futures; the backtest so far trades only BTC-PERPETUAL. `src/backtest/datedfutures.js` holds the rules for trading Deribit's dated BTC futures instead. It is pure code: no data, no network. Issue #402 is built in four parts: this one (#408), the history and the adjusted series (#409), the run path (#410) and the research backtest and report (#411). This file describes each part as it lands.

## Contracts

- Name: `BTC-<day><MON><yy>`, the day without a zero pad (`BTC-26DEC25`, `BTC-7DEC26`). Expiry is 08:00 UTC on that date.
- Quarterlies expire on the last Friday of March, June, September and December. `quarterlyExpiries(from, to)` lists them. The rule matches the contracts Deribit's chart endpoint returned data for on 2026-12-07 (for example `BTC-28SEP18`, `BTC-26DEC25`, `BTC-27MAR26`).
- Spec (`datedSpec(name)`): inverse, settled in BTC, tick 2.5 USD, contract size 10 USD, maker fee 0.00015 and taker fee 0.00035. These are the values Deribit's public `get_instruments` listed for every BTC dated future on 2026-12-07, checked by hand once and not by CI. To check them again, call `https://www.deribit.com/api/v2/public/get_instruments?currency=BTC&kind=future` and compare `tick_size`, `contract_size`, `maker_commission`, `taker_commission` and `settlement_currency` of the dated entries with `BTC_DATED` and `datedSpec` in the module. The API does not version them, so an older period uses today's values, as for the perpetual (`docs/data.md`).
- `public/get_instruments` with `expired=true` lists only the contracts that expired on the day of the call (one, on 2026-12-07), so names cannot be listed from it. The names come from the quarterly rule, and a name is accepted only when the chart endpoint returns candles for it (the data part, not this one).

## The roll rule

- Hold the nearest quarterly that is not inside its last `ROLL_DAYS = 7` days (`heldContract(time)`).
- At expiry minus 7 days, 08:00 UTC, close the position on the old contract and open the same size on the next quarterly in the same minute (`rollSchedule(from, to)`).
- A contract inside its last 7 days, or expired, is refused (`assertTradable` throws `ExpiryError`, code `CONTRACT_EXPIRING` or `CONTRACT_EXPIRED`).

Why 7. The roll has to happen well before the expiry settlement at 08:00 UTC on the expiry day (Deribit settles at a delivery price taken from its index, see its contract specifications), so no position depends on the last days of a converging contract. It must not be so early that the expiring contract is thin. Measured on 2026-12-07 from the public daily candles (27 quarterlies, `BTC-29MAR19` to `BTC-26SEP25`; the share is the next quarterly's USD turnover divided by the sum of both, over the three days that end N days before expiry, median of the 27): 0.35 at N=2 to 5, 0.36 at N=7, 0.37 at N=10, 0.31 at N=14. The expiring contract is still the larger of the two a week before expiry, so a one-week roll does not trade the thin side, and there is no sharp handover day in the data that argues for another N. Seven days also lands the roll on the same weekday and hour every quarter (Friday 08:00 UTC). This is a judgement from one measurement, not a tested optimum; the report in part D does not tune N.

## What a roll costs

`rollCost({size, oldPrice, newPrice})` prices the two legs: a taker fee on each (`takerFee * amountUsd / price` in BTC) and `slippageTicks` ticks (default 2, the simulated broker's default) against the trader on each. The basis between the two contracts is not a cost of the roll. It sits in the prices the two legs trade at, and `gap = oldPrice - newPrice` is what the adjusted series removes (part B). A long position that rolls in contango sells the old contract and buys the dearer new one: the position carries the same USD size, so the basis shows as the new contract's higher entry price, not as a fee.

The module checks names and times, not sizes or prices: `rollCost` does not test that `size` is a multiple of the contract size, that prices sit on the tick grid or that the two prices are close. The broker and the run path (part C) own those checks.
