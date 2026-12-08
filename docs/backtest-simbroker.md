# SimBroker: the simulated Deribit broker

`src/backtest/simbroker.js` stands in for Deribit during a backtest. It accepts the engine's orders,
decides when and at what price they fill against historical 1-minute bars, charges fees and funding,
and keeps the account. It implements the order and account side of the data-connector interface
(`src/interfaces/iDataConnector.js`, `docs/connector-interface.md`). Bars and bar subscriptions
(`getBars`, `subscribeBars`) belong to the historical data connector and are not implemented here.

The fill rules below were chosen so that, when the bar data cannot say what happened, the backtest
assumes the fill timing and price that are worse for the strategy. That pessimism covers fills only.
Funding is modelled only when a `fundingSeries` (or a non-zero `fundingRate8h`) is supplied; with the
defaults it is zero, and `getAccount().funding_modelled` is then `false`. Deribit funding is usually
positive, so a run without it flatters long positions. Results can also differ from live trading in
either direction through the known biases listed at the end: stops trigger on trade price instead of
mark price, there is no margin or liquidation, no queue model and no fee tiers.

Tests: `__tests__/backtest.simbroker.unit.test.js`.

## Driving it

```js
const SimBroker = require('./src/backtest/simbroker');
const broker = new SimBroker();                  // defaults below
await broker.subscribeOrderUpdates('BTC-PERPETUAL', (orders) => logic.handleOrderUpdates(orders));

for (const bar of oneMinuteBars) {               // {time (ms, bar open), open, high, low, close}
    const fills = broker.process(bar);           // 1. fill orders that were resting before this bar
    // 2. the harness fires closed-timeframe bar callbacks here
    await broker.flushUpdates();                 // 3. deliver order updates to the callbacks
}
```

`process(bar, instrument)` is synchronous and returns the fills in the order they happened. It never
reads the clock and uses no randomness. Bar times must strictly increase per instrument, and a bar
whose high or low does not contain its open and close is rejected.

## Timing

- An order placed after `process(bar t)` (in a bar callback or an order-update callback) is first
  eligible on bar t+1. A decision made on bar t never fills on bar t.
- An edited stop (`editStopOrder`) counts as newly placed: the new price applies from the next bar.
- Order updates are queued and delivered by `flushUpdates()`, one callback call per event, awaited in
  order. Each call receives an array of order objects, as the Deribit `user.orders.*` channel does.
- One exception, needed for honesty, is described under "Same-bar entry and stop" below.

## Orders

| Type | `orderType` | Notes |
|---|---|---|
| Limit | `buy_limit`, `sell_limit` | Price must be a multiple of the tick size |
| Stop-market | `buy_stop_market`, `sell_stop_market` | Price is the trigger price, also on the tick grid |
| Market | `buy_market`, `sell_market` | Fills at the next bar's open |

- Amounts are in USD for an inverse contract and in base units (SOL for SOL_USDC-PERPETUAL) for a linear
  one, and must be a positive multiple of the instrument's contract size (the `orderSizeUSD` parameter keeps
  its name from the connector interface). A bad amount, a price off
  the tick grid, or an unknown type rejects the `placeOrder` promise, as an exchange error does for
  the live connector. Deribit rejects such prices too: errors 10043 `price_wrong_tick` and 10044
  `trigger_price_wrong_tick` on its error-codes page.
- Labels follow the engine's `<uid>|<role>` form. Like `Deribit.placeOrder`, a label ending in
  `|stop` or `|target` is always sent `reduce_only`.
- `cancelByLabel(label)` cancels every open order with that label and resolves `true`, also when
  nothing matched.
- `closeOpenPosition(instrument)` sends a reduce-only market order for the whole position; it fills at
  the next bar's open.
- `getOpenOrders(instrument)` resolves `{result: [...]}` with the resting orders. Market orders never
  rest, so they are not listed.

### Order objects and update sequence

Order objects carry the Deribit fields the engine reads: `order_id` (`SIM-<n>`), `label`,
`instrument_name`, `direction`, `amount`, `filled_amount`, `price` (limits), `stop_price` (stops),
`order_type` (`limit`, `stop_market`, `market`), `order_state`, `reduce_only`, `average_price`,
`creation_timestamp` and `last_update_timestamp` (both the time of the last processed bar).

Sequence per order: placed (`open`; a stop that has not triggered is `untriggered`, as on Deribit),
then `filled` with `filled_amount` equal to `amount`, or `cancelled` (`cancel_reason` is
`user_request` or `reduce_only`). A reduce-only limit that is resized because the position shrank
gets an `open` update with the new `amount`.

## Fill rules

All prices below use the instrument's tick size (0.5 USD for BTC-PERPETUAL; other instruments are in
"Instruments and accounts").

### Limit orders

`fillRule` decides how far the market must trade beyond the limit price before a resting limit fills.
The fill price is the limit price and the fee is the maker rate.

| `fillRule` | Buy limit at L fills when | Sell limit at L fills when |
|---|---|---|
| `trade_through` (default) | low <= L - 1 tick | high >= L + 1 tick |
| `penetrate_n` (`penetrateTicks`, default 2) | low <= L - N ticks | high >= L + N ticks |
| `touch` | low <= L | high >= L |

Why `trade_through` is the default: a bar that only touches the limit says nothing about whether the
order, waiting behind others at that price, was reached. Requiring a trade beyond the price assumes
the queue was not cleared at the touch. `penetrate_n` is stricter; `touch` is optimistic and exists
for sensitivity runs.

**A bar that opens beyond the limit** by at least the fill rule's depth (1 tick for
`trade_through`, N ticks for `penetrate_n`, 0 for `touch`; an open beyond the limit by less falls
through to the high/low check above):

- An order is *marketable on arrival* when the last bar's close, the price when it was placed, was
  at or through its limit (buy: close <= limit; sell: close >= limit). On its first eligible bar such
  an order takes liquidity: it fills at the open plus `slippageTicks` (buy) or minus it (sell), never
  worse than its limit, at the taker rate.
- Any other order was resting in the book when the market gapped through it, whether on its first
  eligible bar or a later one. A resting order fills at its own price, never at a better one, so it
  fills at the limit price at the maker rate (`restingGapFill: 'limit'`, default).
  `restingGapFill: 'open'` fills it at the open instead; that is optimistic and exists only for
  comparison. An order placed before the first bar has no last close and counts as resting.

### Stop-market orders

- A sell stop triggers when the bar's low is at or below the stop price; a buy stop when the high is
  at or above it.
- Fill price: the worse of the stop price and the bar's open (the open, when the bar opens through the
  stop), then `slippageTicks` (default 2) worse. Sell: `min(stop, open) - 2 ticks`; buy:
  `max(stop, open) + 2 ticks`.
- Fee: taker rate.

Why: a stop becomes a market order when it triggers and takes liquidity at whatever price is there.
When price gaps through the stop, the fill is near the gap price, not the stop. Two ticks of
slippage is the top of the plan's 1 to 2 tick range. Slippage, `penetrateTicks` and the one-tick
`trade_through` depth are tick counts, so the price distance differs per instrument (see "Known biases").

### Market orders

Fill at the next bar's open plus `slippageTicks` (buy) or minus it (sell), at the taker rate.

### Reduce-only

A reduce-only order never increases a position or flips it, following Deribit's rules as described in
"Introduction to Reduce-only on Deribit" (Deribit Insights, URL below):

- A reduce-only limit can never exceed the open position. When placed, and after every fill on the
  instrument, its amount is cut to the position size; when there is nothing left to reduce (flat, or a
  position on the same side) it is cancelled. For an order placed while there is nothing to reduce,
  Deribit's documentation is not consistent: the summary table on its error-codes page lists
  `reduce_only_reject`, its complete table does not. SimBroker cancels the order and does not reject
  the request. The engine places its legs only after the entry has filled, so it does not hit this
  case.
- A reduce-only stop is not in the book, so its amount is not cut while it waits. When it triggers,
  it fills at most the position size. If no position is left to reduce, it triggers but executes
  nothing and is reported `cancelled` with `cancel_reason: 'reduce_only'`.
- Deribit also caps several reduce-only orders so their sum fits the position. SimBroker caps each
  order on its own. The engine holds one bracket per instrument, so it has one reduce-only limit at a
  time and the difference does not arise.
- Orders that are not reduce-only can flip a position; the remainder opens at the fill price.

### Same-bar ambiguity

A 1-minute bar gives four prices, not the order in which they traded. `sameBarMode` decides.

**`pessimistic` (default)**

- When a stop and a target for the same position can both fill in one bar, the stop fills. The target
  is then cancelled as reduce-only with nothing to reduce.
- Order of events inside a bar: market orders (at the open), then orders that open or add to a
  position, then stop-market exits, then reduce-only limit exits.
- A reduce-only limit (a take-profit) never fills on a bar in which its position was opened or
  increased.
- When an entry and its stop can both trigger on the entry bar, both fill (see the next section).

**`ohlc_path`**

The bar is assumed to trade along a fixed path: open, low, high, close for an up bar (close >= open)
and open, high, low, close for a down bar. Orders fill in the order the path reaches their trigger
level, and an order can only fill on the part of the path after the previous fill. This is the
common convention, not a measurement; it is optimistic whenever the real path went the other way.

### Same-bar entry and stop

The engine places its stop and target after it sees the entry fill. Live, that takes milliseconds, so
the stop protects the rest of the entry's minute. In the backtest the legs are placed after the bar
has been processed. Making them wait for the next bar would hide every stop-out that happens later in
the entry's bar, which is optimistic.

So a reduce-only leg placed during `flushUpdates` for an entry (same `<uid>`) that filled on the bar
just processed is checked against that bar:

- `pessimistic`: a stop fills if the bar traded at or through it, at the stop price minus (sell) or
  plus (buy) the slippage. A take-profit leg never fills on its entry bar.
- `ohlc_path`: both legs are checked on the rest of the path after the entry's fill point.
- Both modes (issue #197): a stop that is already at or through the price its entry filled at (a sell
  stop at or above it, a buy stop at or below it) triggers at once and fills at that price minus (sell)
  or plus (buy) the slippage, the worse of the stop and the market. The entry's price here is the market
  price at the fill without slippage: the open for a market order or a limit that was marketable on
  arrival, the booked price for a resting limit (its limit, or the open under `restingGapFill: 'open'`).
  This happens when a market entry, or a limit entry, fills far from its plan after a gap. Filling such
  a stop at its own price, beyond where the market traded, would book the gap as profit.

Fills found this way are returned by `flushUpdates()` and their updates are delivered in the same call.

### Fills

Full fills only. An order fills its whole (reduce-only: clamped) amount at one price or not at all.
There is no partial fill and no volume limit.

## Account

One net position per instrument (positive long, negative short): USD for an inverse contract, base units
for a linear one. BTC-PERPETUAL is an inverse contract: one contract is 10 USD, and profit, loss, fees and
funding are paid in BTC. The BTC formulas and field names in this section are the inverse case; linear
contracts, other settlement currencies and per-currency accounts are in "Instruments and accounts" below.

- **Realised P&L** on closing `amount` USD: `pnl_btc = amount * (1/entry - 1/exit)` for a long and the
  negative for a short. Deribit's inverse-future P&L calculator gives the same result (short 3,850 USD
  from 3,850 to 3,600: 0.0694 BTC).
- **Average entry** when adding to a position is the harmonic mean of the fill prices weighted by USD
  amount: `avg = (|size| + amount) / (|size|/avg + amount/price)`. This is the average that makes the
  `1/price` P&L formula add up across fills. Deribit's "Multiple orders average entry price"
  calculator, linked from its help centre, does the same: 100,000 USD at 90,000 plus 100,000 USD at
  100,000 averages 94,736.84, not 95,000. Deribit's API only describes `average_price` as the "Average
  price of trades that built this position".
- **Unrealised P&L** is the same formula at the last bar close (`getUnrealizedPnlBTC`,
  `getPosition().floating_profit_loss`). It is reported separately and not included in equity.
- **Equity in BTC** = deposits + realised P&L - fees + funding (`getEquityBTC`).
  `getAccountTotalBTC()` adds unrealised P&L.
- **Fees** in BTC = rate * amount_usd / fill price. Maker rate (default 0.015%) for limit fills that
  rested; taker rate (default 0.035%) for stop, market and marketable-on-arrival limit fills. Deribit
  states its fees as a percentage of the contract's underlying, which for an inverse contract is the
  USD amount divided by price. The defaults equal the `maker_commission` (0.00015) and
  `taker_commission` (0.00035) that `public/get_instrument` returned for BTC-PERPETUAL on 2026-12-02.
  Fee tiers and rebates are not modelled.
- **Funding** is applied on every bar to the position held at the bar's open, valued at the open:

  `received_btc = -sign(size) * rate_8h * (|size_usd| / open) * (bar_ms / 8 h)`

  Sign convention, as Deribit states it: when the funding rate is positive, longs pay shorts; when it
  is negative, shorts pay longs. Deribit computes `Funding Payment = Funding Rate * Position Size *
  Time Fraction`, with the time fraction measured against 8 hours and the position in BTC (USD 10,000
  at 10,000 is 1 BTC). Its own example, a 1 BTC long for one minute at 0.05%, pays
  0.000001041667 BTC; the tests reproduce it.

  Rates come from `fundingSeries` (`[{time_ms, rate}]`, each an 8-hour rate that applies from
  `time_ms` until the next entry) or, where no entry applies, the constant `fundingRate8h` (default
  0). Deribit's `public/get_funding_rate_history` returns hourly rows with `interest_8h` and
  `interest_1h`; which field and which edge of the hour the harness maps to `{time_ms, rate}` is the
  harness's decision and should follow the response recorded by the data task (T04). Deribit charges
  no fee on funding. `getAccount().funding_modelled` is `false` while no series entry has applied to
  a bar and `fundingRate8h` is 0, so a result can show that its funding was not modelled.
- **Ledger**: `getLedger()` returns every deposit, fill, fee and funding payment, oldest first. Each
  entry has `type`, `time` (bar open time; the starting deposit has `null`), `label`, `price`, `amount`,
  `fee`, and the resulting `position` and `equity`. Fill entries also carry `order_id`, `direction`,
  `liquidity` and `realized_pnl`; funding entries carry `rate_8h`.

## Instruments and accounts

Every property of an instrument comes from that instrument's own spec. A full spec with a missing or invalid
field is refused, and no BTC-PERPETUAL default is applied to it. The one exception is the legacy config
described below, which is limited to BTC-PERPETUAL.

**Specs.** `src/backtest/instruments.js` reads the `instrument.json` that the data fetcher writes
(`docs/data.md`) and returns a frozen spec:

```js
const {loadInstrumentSpec} = require('./src/backtest/instruments');
const broker = new SimBroker({
    instruments: [loadInstrumentSpec('data/deribit/ETH-PERPETUAL/instrument.json'),
                  loadInstrumentSpec('data/deribit/SOL_USDC-PERPETUAL/instrument.json')],
    deposits: {ETH: 10, USDC: 10000},
    fundingSeries: {'ETH-PERPETUAL': ethFunding, 'SOL_USDC-PERPETUAL': solFunding},
});
```

The loader requires `instrument_name` (a `*-PERPETUAL` name), `kind` (`future`), `inverse` (a boolean; the
fetcher writes `null` when Deribit omits `instrument_type`, and that is refused, not guessed), `tick_size`
and `contract_size` (finite numbers above 0), the three currencies, and both commissions (fractions from 0
up to, not including, 1). A file that cannot be read, is not JSON or is not an object is refused with the file
named. The settlement currency must match the contract type: base currency for inverse, quote currency for
linear. Dated futures, options and spot are not simulated. A legacy `{name, tickSize, contractSize}` config
is accepted only for BTC-PERPETUAL; every other name, ETH-PERPETUAL included, is refused (below).

**One position per instrument, one account per settlement currency.** An inverse contract settles in its
base currency (ETH-PERPETUAL: ETH). A linear USDC contract settles in USDC. Each currency has its own
deposits, realised P&L, fees and funding, and nothing is netted or converted between them.
`getEquity(currency)` and `getAccountTotal(currency)` read one account; `getAccount().accounts` has all of
them. The `*_btc` fields of `getAccount()` and `getEquityBTC()` keep their meaning (the BTC account, zero when
none exists), and `getUnrealizedPnlBTC` throws for an instrument that settles in another currency.
`getUnrealizedPnl(instrument)` is in the instrument's settlement currency. `getUsdView({ETH: 3000, USDC: 1})`
adds up equity at the prices you supply; it needs a price for every currency and assumes none. A price is
never supplied by the broker, so USD figures are only as good as the series the harness passes in.

Ledger entries and fills gain a `currency` field, and an entry's `equity` is the equity of that currency's
account (for a BTC-only run it is the BTC equity, as before). Funding inputs are per instrument.

| | Inverse (ETH-PERPETUAL: contract 1 USD, tick 0.05) | Linear (SOL_USDC-PERPETUAL: contract 0.001 SOL, tick 0.001) |
|---|---|---|
| Order amount and position size | USD | base units (SOL) |
| Realised P&L | `amount * (1/entry - 1/exit)`, long; negative for a short | `amount * (exit - entry)`, long; negative for a short |
| Average entry | harmonic mean weighted by USD | arithmetic mean weighted by base amount |
| Fee | `rate * amount / price` | `rate * amount * price` |
| Funding received | `-sign * rate_8h * (abs(amount) / open) * (bar_ms / 8 h)` | `-sign * rate_8h * (abs(amount) * open) * (bar_ms / 8 h)` |
| Paid in | base currency | quote currency (USDC) |

Hand-computed examples are in `__tests__/backtest.instruments.unit.test.js`. For ETH-PERPETUAL: a 200 USD
long from 2000 to 2100 earns `200 * (1/2000 - 1/2100) = 0.0047619048` ETH. For SOL_USDC-PERPETUAL: 100 SOL from
150 to 160 earns `100 * 10 = 1000` USDC.

**Sources and what is confirmed.** The tick size, contract size, contract type, settlement currency and
commissions come from `public/get_instrument`, which was read for four instruments on 2026-12-02 (ETH-PERPETUAL, SOL_USDC-PERPETUAL, BTC_USDC-PERPETUAL and BTC-PERPETUAL, whose commissions are the BTC defaults). The
ETH-PERPETUAL contract (1 USD, tick 0.05, settled in ETH, `instrument_type` `reversed`) matches the issue.
Deribit's support pages returned HTTP 403 to the tool used to research this, so the points below that rest on
those pages were read through a search summary and not from the page text itself.

- Confirmed through that summary (Funding Specifications): `Funding Payment = Funding Rate * Position Size *
  Time Fraction`, time fraction against 8 hours, longs pay shorts when the rate is positive, no fee on
  funding. Its linear example is a 100,000 USDC long in SOL_USDC-PERPETUAL for one minute at 0.075%, paying
  0.15625 USDC. The broker computes the position size of a linear contract as `abs(amount) * open` in USDC,
  and a test reproduces that example (1,000 SOL at 100 USDC, `0.00075 * 100000 / 480`).
- Confirmed through that summary (Linear Perpetual and the 2026-08-18 notice): linear symbols are
  `BASE_QUOTE-PERPETUAL`, quote and settlement are USDC, and contract and minimum order sizes are in the base
  currency.

**Unconfirmed.** Each item has a conservative reading in the code.

1. **Linear P&L formula.** `amount * (exit - entry)` with the amount in base units is the standard linear
   contract definition, and no Deribit page that states it could be read. A Deribit-side difference would
   be in how realised P&L is booked: Deribit settles into the cash balance at 08:00 UTC each day, while the
   broker credits it at the fill. Equity is the same at any bar close; the timing of cash is not modelled.
2. **Linear fee basis.** The broker charges `rate * amount * price` in USDC, a percentage of the traded
   notional, using the instrument's `maker_commission` and `taker_commission`. Deribit's fee page says fees are
   a percentage of the contract's underlying, and how that applies to linear contracts could not be read.
3. **Linear funding.** The formula is Deribit's, but the value it applies to is the position at the bar's
   open times the bar's open (a trade price), not the Deribit index price or the mark price. The same
   approximation is already listed for inverse contracts under "Known biases".
4. **Commissions and sizes over time.** `instrument.json` records today's tick size, contract size and fees.
   Deribit changed the contract sizes and tick sizes of its linear USDC perpetuals on 2026-08-18, so a
   backtest of an earlier period on those instruments runs with today's sizes. Fee tiers are not modelled.
5. **USD view.** Valid only at the prices supplied. Conversion between settlement currencies is never done
   inside the broker.

## Options and defaults

| Option | Default | Why the default |
|---|---|---|
| `instruments` | BTC-PERPETUAL: tick 0.5, contract 10 USD, leverage 50 | Deribit contract spec; read from config. Pass specs from `loadInstrumentSpec` for any other instrument (next section) |
| `fillRule` | `trade_through` | A touch does not prove the queue was reached |
| `penetrateTicks` | 2 | Used only by `penetrate_n` |
| `slippageTicks` | 2 | Top of the plan's 1 to 2 tick range. Ticks, not price: the same on every instrument |
| `sameBarMode` | `pessimistic` | Stop before target; entry and stop both fill |
| `restingGapFill` | `limit` | A resting order never fills better than its price |
| `makerFee` / `takerFee` | the spec's commissions; 0.00015 / 0.00035 for a legacy config | Deribit instrument commissions, 2026-12-02. An explicit option overrides only the named instrument: an object keyed by instrument name, or a bare number with a single instrument. The `broker.makerFee` and `broker.takerFee` properties read back only a bare-number option or, when every instrument is a legacy config, the legacy default; they are `undefined` otherwise and are never the rate charged |
| `fundingSeries` / `fundingRate8h` | none / 0 | Supply the historical series for a real run. With more than one instrument both are objects keyed by instrument name |
| `barMs` | 60000 | 1-minute bars |
| `depositBTC` | 1 when a BTC-settled instrument exists, else none | Starting equity |
| `deposits` | none | Starting equity by settlement currency, `{ETH: 10, USDC: 10000}` |

## Known biases

These make backtest results differ from live trading. None of them is corrected here.

1. **Trigger price.** Live stops are sent with `trigger: mark_price` (`src/deribit.js`). The backtest
   triggers on trade prices from the bars. Mark price is smoothed against the index, so wicks in the
   trade price can trigger backtest stops that live stops would not, and the other way round.
2. **Inside the bar.** 1-minute bars cannot order the events inside a minute. `pessimistic` assumes the
   worst order and `ohlc_path` assumes a fixed path; neither knows the real one.
3. **No partial fills, no volume limit.** Every fill is full, whatever the bar's volume.
4. **No queue position.** A limit is assumed filled once price trades through it. `trade_through`
   approximates "the queue in front was cleared"; it is not a queue model.
5. **Funding approximation.** Funding is charged per bar on the position at the bar's open, valued at
   the bar's open (a trade price) instead of the Deribit index. A position opened inside a bar pays
   nothing for that bar; one closed inside a bar pays the whole bar.
6. **No margin or liquidation.** Orders are never rejected for insufficient margin and positions are
   never liquidated.
7. **No exchange price bands, no fee tiers, no order-rate limits.**
8. **Tick-based slippage is not comparable across instruments.** `slippageTicks` (default 2),
   `penetrateTicks` and the one-tick `trade_through` depth count ticks, and a tick is a different price
   distance on each instrument. At the default 2 ticks: BTC-PERPETUAL 1 USD (about 0.01% at 10,000),
   ETH-PERPETUAL 0.10 USD (0.005% at 2,000) and SOL_USDC-PERPETUAL 0.002 USDC (about 0.001% at 150). Fills on
   fine-tick linear contracts are therefore close to frictionless under the defaults, which is optimistic;
   raise `slippageTicks` for them, and do not compare results across instruments at one setting.
9. **Legacy configs.** `{name, tickSize, contractSize}` (no `inverse`, no `settlementCurrency`) is accepted
   only for `BTC-PERPETUAL`, and means an inverse contract settled in BTC, with the default fees (Deribit's
   BTC-PERPETUAL commissions, read on 2026-12-02). Every other name, `ETH-PERPETUAL` included, is refused and
   must be built from a full spec with `loadInstrumentSpec`, so it cannot silently take default fees, tick size
   or contract type. A legacy config that carries
   any spec key (`quoteCurrency`, `makerFee`, ...) is refused. The loader and full specs have no such
   defaults.

## Sources (Deribit)

- Inverse perpetual contract specification (contract size 10 USD, tick 0.5 USD, funding sign, funding
  formula and example): https://support.deribit.com/hc/en-us/articles/31424954847133-Inverse-Perpetual
- Funding specifications (sign convention, payment formula, no fee on funding):
  https://support.deribit.com/hc/en-us/articles/31424939178397-Funding-Specifications
- Reduce-only rules (clamp to the open position, downward adjustment, stops at trigger, cancel):
  https://insights.deribit.com/exchange-updates/introduction-to-reduce-only-on-deribit/
- Stop-market order (trigger on mark, index or last price; reduce-only never increases a position):
  https://support.deribit.com/hc/en-us/articles/25944761463453-Stop-Market
- Fees (maker-taker model, fees as a percentage of the underlying):
  https://support.deribit.com/hc/en-us/articles/25944746248989-Fees
- Instrument commissions and sizes:
  https://www.deribit.com/api/v2/public/get_instrument?instrument_name=BTC-PERPETUAL
  (and `ETH-PERPETUAL`, `SOL_USDC-PERPETUAL`, `BTC_USDC-PERPETUAL`: tick, contract size, `instrument_type`,
  `settlement_currency`, commissions, read on 2026-12-02)
- Linear perpetual contract specification (symbols, USDC quote and settlement, daily settlement at 08:00 UTC):
  https://support.deribit.com/hc/en-us/articles/31424969384605-Linear-Perpetual
- Linear USDC perpetual contract-size and tick-size change of 2026-08-18 (contract sizes are in the base
  currency, for example 0.001 SOL):
  https://insights.deribit.com/exchange-updates/contract-specifications-change-for-linear-usdc-perpetuals/
- Calculators, including "Inverse future PNL calculator" and "Multiple orders average entry price":
  https://support.deribit.com/hc/en-us/articles/25944757787805-Google-Sheets-Calculators-and-Formulas
- Error codes (10043 `price_wrong_tick`, 10044 `trigger_price_wrong_tick`):
  https://docs.deribit.com/articles/errors
- `private/buy` (`reduce_only`, order states, `filled_amount` in USD for futures):
  https://docs.deribit.com/api-reference/trading/private-buy
- `private/get_position` (`average_price`, `size` in USD):
  https://docs.deribit.com/api-reference/account-management/private-get_position
- `public/get_funding_rate_history`:
  https://docs.deribit.com/api-reference/market-data/public-get_funding_rate_history
