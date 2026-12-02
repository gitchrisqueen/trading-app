# Data-connector interface

`src/interfaces/iDataConnector.js` is the base class every connector extends. `TradingLogic`
(`src/tradinglogic.js`) reaches its connector only through `this._DataConnector`. The live
implementation is `Deribit` (`src/deribit.js`). The in-memory fake is `__mocks__/fakeDataConnector.js`.
The backtest broker `src/backtest/simbroker.js` implements the order and account side (every method
except `getBars` and `subscribeBars`); see `docs/backtest-simbroker.md`.

Base methods throw `<Class>.<method>() not implemented`. `iDataConnector.METHOD_NAMES` lists the
methods; `__tests__/iDataConnector.contract.unit.test.js` checks that `Deribit` and the fake override
each one with the same arity.

Line numbers are for `src/tradinglogic.js` and are correct for this commit.

| Method | Args | Returns | Called from |
|---|---|---|---|
| `init` | none | `Promise<void>` | tradinglogic.js:241 |
| `getInstruments` | none | `Map<string, {volume, open_interest}>` (sync) | tradinglogic.js:215 |
| `getOrderTypes` | none | `{buylimit, selllimit, buystopmarket, sellstopmarket}` strings (sync) | tradinglogic.js:1415, 1421, 1428, 1453, 1458, 1463, 1557, 1559, 1568, 1570, 1782 |
| `setupPositionSubscriptions` | `instrument: string` | `Promise<void>` | tradinglogic.js:253 |
| `subscribeOrderUpdates` | `instrument: string, onCallback(orders: Array)` | `Promise<void>` | tradinglogic.js:260 |
| `subscribeBars` | `instrument: string, timeframe: string, onCallback(update: BarUpdate)` | `Promise<void>` | tradinglogic.js:289 |
| `getBars` | `instrument: string, start: ms, stop: ms, resolution: string` | `Promise<Bar[]>` (`Deribit` does not meet this yet: see Known gap below) | tradinglogic.js:849 |
| `getCurrentPriceStored` | `instrument: string` | `number`, 0 if none (sync) | tradinglogic.js:661, 664 |
| `isLoggedIn` | none | `boolean` (sync) | tradinglogic.js:2201 |
| `getAccountTotalBTC` | none | `number` (sync) | tradinglogic.js:2202 |
| `getPosition` | none | `{size, floating_profit_loss, leverage}` (sync); `size` is null when unknown | tradinglogic.js:1669, 2505 |
| `getOpenOrders` | `instrument: string` | `Promise<{result: OpenOrder[]}>`, or `null` when the request failed | tradinglogic.js:2232 |
| `placeOrder` | `instrument, orderType, orderSizeUSD, price, label = "tradingapp", reduceOnly = false` | `Promise<void>`, rejects on error | tradinglogic.js:1642 |
| `cancelByLabel` | `label: string` | `Promise<*>`, `false` when the cancel failed | tradinglogic.js:2415, 2605, 2606, 2607, 2623, 2624, 2633, 2634 |
| `editStopOrder` | `orderId: string, orderSizeUSD: number, stopPrice: number` | `Promise<void>` | tradinglogic.js:2467, 2484 |
| `closeOpenPosition` | `instrument: string` | `Promise<*>`, `false` when the close failed | tradinglogic.js:1906 |

## Shapes

- `Bar`: `{time (ms), open, high, low, close}`. `getBars` must resolve an array, oldest first, empty on no data. The caller loops it with `for (const bar of bars)` (tradinglogic.js:852).
- `BarUpdate` (subscription payload): `{status?, tick (ms), open, high, low, close}`. `status === 'no_data'` is ignored (tradinglogic.js:890).
- `OpenOrder`: fields read by the logic are `label` (`<bracketUid>|<stop|target|entry>`), `order_id`, `direction`, `amount`, `stop_price`.
- `placeOrder` label is `<uid>|<index>`; the part after the last `|` is the order role. `orderType` is a value from `getOrderTypes()`.
- The logic reads `label`, `order_state`, `filled_amount` and `direction` from each order-update object to arm and cancel bracket legs, then re-reads open orders.

## Callback semantics

Since T10 (issue #55) the callbacks the logic passes to `subscribeOrderUpdates` and `subscribeBars` do not handle the event themselves. Each one adds the event to the logic's serial event queue (`TradingLogic.enqueueEvent`) and returns a promise:

- Events are handled one at a time, in the order the connector called the callbacks, across all bar timeframes and order updates. The start-up steps of `init` (the open-orders reconcile, each timeframe's bar load and its assessment) go through the same queue.
- The returned promise resolves to `true` when the event was handled and `false` when its handler threw. It never rejects, so a connector can ignore it, as `Deribit` does, or await it, as the simulated broker's `flushUpdates()` does.
- A handler error is printed with `console.error` (even when debug is off) as `[TradingLogic.js] ERROR Event <type> failed: <stack>`, and the next event runs.
- A connector may call a callback while an event is being handled, for example from inside `placeOrder`. The new event is queued behind the current one, and the promise resolves at once to `undefined`, because waiting for it there would deadlock the queue.
- A connector must not rely on two callbacks running at the same time. A slow `getOpenOrders` or `placeOrder` delays every later event. When more than `maxEventQueueLength` events (default 100) are waiting, `console.warn` prints the running and newest event types once per overflow.

## Not in the interface

These exist on `Deribit` but `TradingLogic` never calls them through `_DataConnector`, so they are not part of the contract: `disconnect`, `getPortfolioEquityBTC`, `getPortfolioTotalPLBTC`, `getOpenStopOrders`, `setCurrentPriceStored`, `getCurrentPriceLive`, `subscribePositionChanges`, `subscribePortfolioUpdates`, `subscribeTicker`, `retrieveAccountSummary`, `retrieveAPIInstruments`, `log`. The TD Ameritrade connector was removed in #79 (issue #48), so `Deribit` is the only live implementation.

## Optional method

`getInitialPosition(instrument)` is called only when the connector has it (tradinglogic.js:1683), to re-read the position after a market close or while it is unknown. A connector without it keeps the position its subscriptions report.

## Known gap in `Deribit`

`Deribit.getBars` (deribit.js:186) builds the bars array inside a `.then(...)` chain on the API promise, then ends with `return chart_data;` (deribit.js:249), the raw API promise. It resolves to the raw API response (`{result: ...}`), not `Bar[]`, and the `.catch` fallback to `[]` is discarded. The caller's `for (const bar of bars)` (tradinglogic.js:852) therefore does not get the array the interface requires. This PR documents the gap and does not fix it; issue #81 tracks the fix. Until then the fake connector, not `Deribit`, matches the `Bar[]` contract for `getBars`.
