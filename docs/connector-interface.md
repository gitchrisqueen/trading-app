# Data-connector interface

`src/interfaces/iDataConnector.js` is the base class every connector extends. The engine reaches its connector
in two places: `TradingLogic` (`src/tradinglogic.js`, `this._DataConnector`) for market data, account size and
order types, and `TradeManager` (`src/engine/trademanager.js`, `this.broker`) for orders and the position. The
TradeManager uses only the order, position and account methods, named in `src/interfaces/iBroker.js` (task T17;
see [architecture.md](architecture.md)). The live implementation is `Deribit` (`src/deribit.js`). The in-memory
fake is `__mocks__/fakeDataConnector.js`. The backtest broker `src/backtest/simbroker.js` implements the order
and account side (every method except `getBars` and `subscribeBars`); see `docs/backtest-simbroker.md`.

Base methods throw `<Class>.<method>() not implemented`. `iDataConnector.METHOD_NAMES` lists the
methods; `__tests__/iDataConnector.contract.unit.test.js` checks that `Deribit` and the fake override
each one with the same arity. `__tests__/iBroker.contract.unit.test.js` checks the iBroker subset on `Deribit`,
`SimBroker` and the fake, and checks that the TradeManager calls nothing else on its broker.

Callers are named by file and method, so the table survives line moves.

| Method | Args | Returns | Called from |
|---|---|---|---|
| `init` | none | `Promise<void>` | tradinglogic.js `init` |
| `getInstruments` | none | `Map<string, {volume, open_interest}>` (sync) | tradinglogic.js `init` (the instrument must be listed); `getMostLiquidInstrument` (legacy market setup only) |
| `getOrderTypes` | none | `{buylimit, selllimit, buystopmarket, sellstopmarket}` strings (sync) | tradinglogic.js `getBracketOrderBlank`; trademanager.js `placeQueuedBracketOrders`, `getProtectiveLegs` |
| `setupPositionSubscriptions` | `instrument: string` | `Promise<void>` | tradinglogic.js `init` |
| `subscribeOrderUpdates` | `instrument: string, onCallback(orders: Array)` | `Promise<void>` | tradinglogic.js `init` |
| `subscribeBars` | `instrument: string, timeframe: string, onCallback(update: BarUpdate)` | `Promise<void>` | tradinglogic.js `init` |
| `getBars` | `instrument: string, start: ms, stop: ms, resolution: string` | `Promise<Bar[]>` (`Deribit` does not meet this yet: see Known gap below) | tradinglogic.js `getAPIBars` |
| `getCurrentPriceStored` | `instrument: string` | `number`, 0 if none (sync) | tradinglogic.js `getCurrentPrice` |
| `isLoggedIn` | none | `boolean` (sync) | tradinglogic.js `getAccountTotalUSD` |
| `getAccountTotalBTC` | none | `number` (sync) | tradinglogic.js `getAccountTotalUSD` |
| `getAccountTotal` | `currency: string` | `number` (sync); `NaN` when the total is unknown (see below) | tradinglogic.js `getSizingEquity`, `getRiskEquity` (instruments not settled in BTC) |
| `getPosition` | none | `{size, floating_profit_loss, leverage}` (sync); `size` is null when unknown | tradinglogic.js `getLeverage`; trademanager.js `readPositionSize` |
| `getOpenOrders` | `instrument: string` | `Promise<{result: OpenOrder[]}>`, or `null` when the request failed | trademanager.js `getOpenOrdersAsBracketOrdersMap` |
| `placeOrder` | `instrument, orderType, orderSizeUSD, price, label = "tradingapp", reduceOnly = false` | `Promise<void>`, rejects on error | trademanager.js `getOrderPromise` |
| `cancelByLabel` | `label: string` | `Promise<*>`, `false` when the cancel failed | trademanager.js `getClosePromise` |
| `editStopOrder` | `orderId: string, orderSizeUSD: number, stopPrice: number` | `Promise<boolean>`, `false` when the edit failed (never rejects for a refusal) | trademanager.js `moveStop`, `fitStopToPosition` |
| `closeOpenPosition` | `instrument: string` | `Promise<*>`, `false` when the close failed | trademanager.js `flattenBracket` |

## Shapes

- `Bar`: `{time (ms), open, high, low, close}`. `getBars` must resolve an array, oldest first, empty on no data. The caller loops it with `for (const bar of bars)` (tradinglogic.js `getAPIBars`).
- `BarUpdate` (subscription payload): `{status?, tick (ms), open, high, low, close}`. `status === 'no_data'` is ignored (tradinglogic.js `addSubscribedBarToMap`).
- `OpenOrder`: fields read by the logic are `label` (`<bracketUid>|<stop|target|entry>`), `order_id`, `direction`, `amount`, `stop_price`.
- `placeOrder` label is `<uid>|<index>`; the part after the last `|` is the order role. `orderType` is a value from `getOrderTypes()`.
- The logic reads `label`, `order_state`, `filled_amount` and `direction` from each order-update object to arm and cancel bracket legs, then re-reads open orders.

## Callback semantics

Since T10 (issue #55) the callbacks the logic passes to `subscribeOrderUpdates` and `subscribeBars` do not handle the event themselves. Each one adds the event to the logic's serial event queue (`TradingLogic.enqueueEvent`) and returns a promise:

- Events are handled one at a time, in the order the connector called the callbacks, across all bar timeframes and order updates. The start-up steps of `init` (the open-orders reconcile, each timeframe's bar load and its assessment) go through the same queue.
- The returned promise resolves to `true` when the event was handled and `false` when its handler threw. It never rejects, so a connector can ignore it, as `Deribit` does, or await it, as the simulated broker's `flushUpdates()` does.
- A handler error is printed with `console.error` (even when debug is off) as `[TradingLogic.js] ERROR Event <type> failed: <stack>`, and the next event runs.
- A connector may call a callback while an event is being handled, for example from inside `placeOrder`. The new event is queued behind the current one, and the promise resolves at once to `undefined`, because waiting for it there would deadlock the queue.
- A connector must not rely on two callbacks running at the same time. A slow `getOpenOrders` or `placeOrder` delays every later event. When more than `maxEventQueueLength` events (default 100) are waiting, `console.warn` prints the running and newest event types once per overflow. While one handler runs longer than `maxEventDurationMs` (constructor option, default 60000 ms of real time), `console.error` prints `[TradingLogic.js] ERROR Event <type> has been running for <n> ms ...` once per interval. The handler is never cancelled or skipped.
- In an LTF bar event, a failure in `placeQueuedBracketOrders` or in the assessment (for example `Trend is not known`) does not skip `handleOpenOrders`: open orders are still polled, then the event reports the first error.

## Not in the interface

These exist on `Deribit` but neither `TradingLogic` nor `TradeManager` calls them, so they are not part of the contract: `disconnect`, `getPortfolioEquityBTC`, `getPortfolioTotalPLBTC`, `getOpenStopOrders`, `setCurrentPriceStored`, `getCurrentPriceLive`, `subscribePositionChanges`, `subscribePortfolioUpdates`, `subscribeTicker`, `retrieveAccountSummary`, `retrieveAPIInstruments`, `log`. The TD Ameritrade connector was removed in #79 (issue #48), so `Deribit` is the only live implementation.

## Optional methods

`getInstrumentSpec(instrument)` (T18) returns the instrument facts the engine sizes from: `{inverse, tickSize,
contractSize, settlementCurrency, takerFee, minSize?, slippageTicks?}`. `TradingLogic.getBracketTradeSize` calls it
when the engine has no `instrumentSpec` option; with neither, no trade is sized. `Deribit`, `SimBroker`,
`HistoricalDataConnector` and the fake have it.

`getInitialPosition(instrument)` is called only when the connector has it (trademanager.js `refreshPosition`), to re-read the position after a market close or while it is unknown. A connector without it keeps the position its subscriptions report.

`refreshPositionIfOlderThan(instrument, maxAgeMs)` (issue #169) is called once per poll when the connector has it
(trademanager.js `refreshStalePosition`), in place of the unknown-size `refreshPosition` call. It re-reads the
position through `getInitialPosition` when the size is unknown or the cache was last written more than `maxAgeMs`
ago, so a lost subscription update or a failed subscribe is not trusted for long. A failed read leaves the size
unknown, never the old number. After failed reads it waits 1 s, 2 s, 4 s and so on, up to `maxAgeMs`, before the next
read, so a throttled endpoint is not asked once per poll. The limit is the engine parameter `maxPositionAgeMs` (1 s to
1 h, default 30 s; a missing key is the default). `Deribit` has it; `SimBroker`, whose position is always current,
does not. In `Deribit`, `getInitialPosition` sends one read at a time, and a subscription message that arrives while a
read is in flight is kept over the read's answer or failure.

## Account total per currency

`getAccountTotal(currency)` (T18; in the interface since issue #154) returns the account total in one settlement
currency, with the meaning of `getAccountTotalBTC`: the equity, which already includes the open P&L.
`getAccountTotal('BTC')` equals `getAccountTotalBTC()`. The engine calls it only for an instrument that does not
settle in BTC. `Deribit` keeps one portfolio per currency named in its `accountCurrencies` constructor option, each
filled by `get_account_summary(<currency>)` and the `user.portfolio.<currency>` channel after BTC is set up. A
currency it was not asked to track, or that has not reported a finite equity, is `NaN`, never 0. BTC is unchanged:
it reads `getAccountTotalBTC()`, whose starting portfolio holds an equity of 0 until the first BTC summary. A failed
summary or subscription for one currency is printed with `console.error` and leaves that currency `NaN`; BTC is not
affected.
The client resolves an exchange error as `{error}` rather than rejecting, so a rejection, an `{error}` reply, a summary
without a finite equity, and a subscribe reply that does not list the channel all count as failures. After a failed
subscription no listener is added. Each currency other than BTC records when its portfolio was last received, and
`refreshAccountIfOlderThan` re-reads every currency whose channel is subscribed once its own portfolio is older than
the age it is given (#284). A failed re-read keeps the old figure and its old time, so the risk limits keep treating
it as stale.
The fake returns its `accountTotals` entry or `NaN`. `SimBroker` and `HistoricalDataConnector` throw for a currency
no instrument settles in. The risk limits read `Deribit`'s equity from `getEquitySnapshot(currency)`, asked for the
instrument's settlement currency (BTC without a spec). A currency that is not tracked, has not reported, or is older
than `maxEquityAgeMs` is unknown, so every entry on that instrument is refused (equity unknown); the figure of another
currency is never used.

## Known gap in `Deribit`

`Deribit.getBars` (deribit.js:186) builds the bars array inside a `.then(...)` chain on the API promise, then ends with `return chart_data;` (deribit.js:249), the raw API promise. It resolves to the raw API response (`{result: ...}`), not `Bar[]`, and the `.catch` fallback to `[]` is discarded. The caller's `for (const bar of bars)` (tradinglogic.js `getAPIBars`) therefore does not get the array the interface requires. This PR documents the gap and does not fix it; issue #81 tracks the fix. Until then the fake connector, not `Deribit`, matches the `Bar[]` contract for `getBars`.
