# Data-connector interface

`src/interfaces/iDataConnector.js` is the base class every connector extends. `TradingLogic`
(`src/tradinglogic.js`) reaches its connector only through `this._DataConnector`. The live
implementation is `Deribit` (`src/deribit.js`). The in-memory fake is `__mocks__/fakeDataConnector.js`.

Base methods throw `<Class>.<method>() not implemented`. `iDataConnector.METHOD_NAMES` lists the
methods; `__tests__/iDataConnector.contract.unit.test.js` checks that `Deribit` and the fake override
each one with the same arity.

Line numbers are for `src/tradinglogic.js` and are correct for this commit.

| Method | Args | Returns | Called from |
|---|---|---|---|
| `init` | none | `Promise<void>` | tradinglogic.js:201 |
| `getInstruments` | none | `Map<string, {volume, open_interest}>` (sync) | tradinglogic.js:175 |
| `getOrderTypes` | none | `{buylimit, selllimit, buystopmarket, sellstopmarket}` strings (sync) | tradinglogic.js:1262, 1268, 1275, 1300, 1305, 1310, 1399, 1401, 1410, 1412 |
| `setupPositionSubscriptions` | `instrument: string` | `Promise<void>` | tradinglogic.js:213 |
| `subscribeOrderUpdates` | `instrument: string, onCallback(orders: Array)` | `Promise<void>` | tradinglogic.js:218 |
| `subscribeBars` | `instrument: string, timeframe: string, onCallback(update: BarUpdate)` | `Promise<void>` | tradinglogic.js:236 |
| `getBars` | `instrument: string, start: ms, stop: ms, resolution: string` | `Promise<Bar[]>` (`Deribit` does not meet this yet: see Known gap below) | tradinglogic.js:696 |
| `getCurrentPriceStored` | `instrument: string` | `number`, 0 if none (sync) | tradinglogic.js:513 |
| `isLoggedIn` | none | `boolean` (sync) | tradinglogic.js:1484 |
| `getAccountTotalBTC` | none | `number` (sync) | tradinglogic.js:1485 |
| `getPosition` | none | `{size, floating_profit_loss, leverage}` (sync) | tradinglogic.js:1552, 1765 |
| `getOpenOrders` | `instrument: string` | `Promise<{result: OpenOrder[]}>` | tradinglogic.js:1515 |
| `placeOrder` | `instrument, orderType, orderSizeUSD, price, label = "tradingapp"` | `Promise<void>`, rejects on error | tradinglogic.js:1467 |
| `cancelByLabel` | `label: string` | `Promise<*>`, result only logged | tradinglogic.js:1680, 1856, 1857, 1858, 1874, 1875, 1884, 1885 |
| `editStopOrder` | `orderId: string, orderSizeUSD: number, stopPrice: number` | `Promise<void>` | tradinglogic.js:1727, 1744 |
| `closeOpenPosition` | `instrument: string` | `Promise<*>` (caller chains `.catch`) | tradinglogic.js:1565 |

## Shapes

- `Bar`: `{time (ms), open, high, low, close}`. `getBars` must resolve an array, oldest first, empty on no data. The caller loops it with `for (const bar of bars)` (tradinglogic.js:699).
- `BarUpdate` (subscription payload): `{status?, tick (ms), open, high, low, close}`. `status === 'no_data'` is ignored (tradinglogic.js:737).
- `OpenOrder`: fields read by the logic are `label` (`<bracketUid>|<stop|target|entry>`), `order_id`, `direction`, `amount`, `stop_price`.
- `placeOrder` label is `<uid>|<index>`; the part after the last `|` is the order role. `orderType` is a value from `getOrderTypes()`.
- Order and bar callbacks may be async. The order-update payload is not read: the logic re-reads open orders.

## Not in the interface

These exist on `Deribit` but `TradingLogic` never calls them through `_DataConnector`, so they are not part of the contract: `disconnect`, `getPortfolioEquityBTC`, `getPortfolioTotalPLBTC`, `getOpenStopOrders`, `getInitialPosition`, `setCurrentPriceStored`, `getCurrentPriceLive`, `subscribePositionChanges`, `subscribePortfolioUpdates`, `subscribeTicker`, `retrieveAccountSummary`, `retrieveAPIInstruments`, `log`. The TD Ameritrade connector was removed in #79 (issue #48), so `Deribit` is the only live implementation.

## Known gap in `Deribit`

`Deribit.getBars` (deribit.js:185) builds the bars array inside a `.then(...)` chain on the API promise, then ends with `return chart_data;` (deribit.js:248), the raw API promise. It resolves to the raw API response (`{result: ...}`), not `Bar[]`, and the `.catch` fallback to `[]` is discarded. The caller's `for (const bar of bars)` (tradinglogic.js:699) therefore does not get the array the interface requires. This PR documents the gap and does not fix it; issue #81 tracks the fix. Until then the fake connector, not `Deribit`, matches the `Bar[]` contract for `getBars`.
