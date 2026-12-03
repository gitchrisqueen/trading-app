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
| `init` | none | `Promise<void>` | tradinglogic.js:245 |
| `getInstruments` | none | `Map<string, {volume, open_interest}>` (sync) | tradinglogic.js:219 |
| `getOrderTypes` | none | `{buylimit, selllimit, buystopmarket, sellstopmarket}` strings (sync) | tradinglogic.js:1499, 1505, 1512, 1537, 1542, 1547, 1641, 1643, 1652, 1654, 1866 |
| `setupPositionSubscriptions` | `instrument: string` | `Promise<void>` | tradinglogic.js:257 |
| `subscribeOrderUpdates` | `instrument: string, onCallback(orders: Array)` | `Promise<void>` | tradinglogic.js:264 |
| `subscribeBars` | `instrument: string, timeframe: string, onCallback(update: BarUpdate)` | `Promise<void>` | tradinglogic.js:302 |
| `getBars` | `instrument: string, start: ms, stop: ms, resolution: string` | `Promise<Bar[]>` (`Deribit` does not meet this yet: see Known gap below) | tradinglogic.js:909 |
| `getCurrentPriceStored` | `instrument: string` | `number`, 0 if none (sync) | tradinglogic.js:718, 721 |
| `isLoggedIn` | none | `boolean` (sync) | tradinglogic.js:2285 |
| `getAccountTotalBTC` | none | `number` (sync) | tradinglogic.js:2286 |
| `getPosition` | none | `{size, floating_profit_loss, leverage}` (sync); `size` is null when unknown | tradinglogic.js:1753, 2589 |
| `getOpenOrders` | `instrument: string` | `Promise<{result: OpenOrder[]}>`, or `null` when the request failed | tradinglogic.js:2316 |
| `placeOrder` | `instrument, orderType, orderSizeUSD, price, label = "tradingapp", reduceOnly = false` | `Promise<void>`, rejects on error | tradinglogic.js:1726 |
| `cancelByLabel` | `label: string` | `Promise<*>`, `false` when the cancel failed | tradinglogic.js:2499, 2689, 2690, 2691, 2707, 2708, 2717, 2718 |
| `editStopOrder` | `orderId: string, orderSizeUSD: number, stopPrice: number` | `Promise<void>` | tradinglogic.js:2551, 2568 |
| `closeOpenPosition` | `instrument: string` | `Promise<*>`, `false` when the close failed | tradinglogic.js:1990 |

## Shapes

- `Bar`: `{time (ms), open, high, low, close}`. `getBars` must resolve an array, oldest first, empty on no data. The caller loops it with `for (const bar of bars)` (tradinglogic.js:912).
- `BarUpdate` (subscription payload): `{status?, tick (ms), open, high, low, close}`. `status === 'no_data'` is ignored (tradinglogic.js:974).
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

These exist on `Deribit` but `TradingLogic` never calls them through `_DataConnector`, so they are not part of the contract: `disconnect`, `getPortfolioEquityBTC`, `getPortfolioTotalPLBTC`, `getOpenStopOrders`, `setCurrentPriceStored`, `getCurrentPriceLive`, `subscribePositionChanges`, `subscribePortfolioUpdates`, `subscribeTicker`, `retrieveAccountSummary`, `retrieveAPIInstruments`, `log`. The TD Ameritrade connector was removed in #79 (issue #48), so `Deribit` is the only live implementation.

## Optional method

`getInitialPosition(instrument)` is called only when the connector has it (tradinglogic.js:1767), to re-read the position after a market close or while it is unknown. A connector without it keeps the position its subscriptions report.

## Known gap in `Deribit`

`Deribit.getBars` (deribit.js:186) builds the bars array inside a `.then(...)` chain on the API promise, then ends with `return chart_data;` (deribit.js:249), the raw API promise. It resolves to the raw API response (`{result: ...}`), not `Bar[]`, and the `.catch` fallback to `[]` is discarded. The caller's `for (const bar of bars)` (tradinglogic.js:912) therefore does not get the array the interface requires. This PR documents the gap and does not fix it; issue #81 tracks the fix. Until then the fake connector, not `Deribit`, matches the `Bar[]` contract for `getBars`.
