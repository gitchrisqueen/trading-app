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
| `init` | none | `Promise<void>` | tradinglogic.js:217 |
| `getInstruments` | none | `Map<string, {volume, open_interest}>` (sync) | tradinglogic.js:191 |
| `getOrderTypes` | none | `{buylimit, selllimit, buystopmarket, sellstopmarket}` strings (sync) | tradinglogic.js:1286, 1292, 1299, 1324, 1329, 1334, 1428, 1430, 1439, 1441, 1653 |
| `setupPositionSubscriptions` | `instrument: string` | `Promise<void>` | tradinglogic.js:229 |
| `subscribeOrderUpdates` | `instrument: string, onCallback(orders: Array)` | `Promise<void>` | tradinglogic.js:234 |
| `subscribeBars` | `instrument: string, timeframe: string, onCallback(update: BarUpdate)` | `Promise<void>` | tradinglogic.js:258 |
| `getBars` | `instrument: string, start: ms, stop: ms, resolution: string` | `Promise<Bar[]>` (`Deribit` does not meet this yet: see Known gap below) | tradinglogic.js:720 |
| `getCurrentPriceStored` | `instrument: string` | `number`, 0 if none (sync) | tradinglogic.js:534, 537 |
| `isLoggedIn` | none | `boolean` (sync) | tradinglogic.js:2072 |
| `getAccountTotalBTC` | none | `number` (sync) | tradinglogic.js:2073 |
| `getPosition` | none | `{size, floating_profit_loss, leverage}` (sync); `size` is null when unknown | tradinglogic.js:1540, 2376 |
| `getOpenOrders` | `instrument: string` | `Promise<{result: OpenOrder[]}>`, or `null` when the request failed | tradinglogic.js:2103 |
| `placeOrder` | `instrument, orderType, orderSizeUSD, price, label = "tradingapp", reduceOnly = false` | `Promise<void>`, rejects on error | tradinglogic.js:1513 |
| `cancelByLabel` | `label: string` | `Promise<*>`, `false` when the cancel failed | tradinglogic.js:2286, 2476, 2477, 2478, 2494, 2495, 2504, 2505 |
| `editStopOrder` | `orderId: string, orderSizeUSD: number, stopPrice: number` | `Promise<void>` | tradinglogic.js:2338, 2355 |
| `closeOpenPosition` | `instrument: string` | `Promise<*>`, `false` when the close failed | tradinglogic.js:1777 |

## Shapes

- `Bar`: `{time (ms), open, high, low, close}`. `getBars` must resolve an array, oldest first, empty on no data. The caller loops it with `for (const bar of bars)` (tradinglogic.js:723).
- `BarUpdate` (subscription payload): `{status?, tick (ms), open, high, low, close}`. `status === 'no_data'` is ignored (tradinglogic.js:761).
- `OpenOrder`: fields read by the logic are `label` (`<bracketUid>|<stop|target|entry>`), `order_id`, `direction`, `amount`, `stop_price`.
- `placeOrder` label is `<uid>|<index>`; the part after the last `|` is the order role. `orderType` is a value from `getOrderTypes()`.
- Order and bar callbacks may be async. The logic reads `label`, `order_state`, `filled_amount` and `direction` from each order-update object to arm and cancel bracket legs, then re-reads open orders.

## Not in the interface

These exist on `Deribit` but `TradingLogic` never calls them through `_DataConnector`, so they are not part of the contract: `disconnect`, `getPortfolioEquityBTC`, `getPortfolioTotalPLBTC`, `getOpenStopOrders`, `setCurrentPriceStored`, `getCurrentPriceLive`, `subscribePositionChanges`, `subscribePortfolioUpdates`, `subscribeTicker`, `retrieveAccountSummary`, `retrieveAPIInstruments`, `log`. The TD Ameritrade connector was removed in #79 (issue #48), so `Deribit` is the only live implementation.

## Optional method

`getInitialPosition(instrument)` is called only when the connector has it (tradinglogic.js:1554), to re-read the position after a market close or while it is unknown. A connector without it keeps the position its subscriptions report.

## Known gap in `Deribit`

`Deribit.getBars` (deribit.js:186) builds the bars array inside a `.then(...)` chain on the API promise, then ends with `return chart_data;` (deribit.js:249), the raw API promise. It resolves to the raw API response (`{result: ...}`), not `Bar[]`, and the `.catch` fallback to `[]` is discarded. The caller's `for (const bar of bars)` (tradinglogic.js:723) therefore does not get the array the interface requires. This PR documents the gap and does not fix it; issue #81 tracks the fix. Until then the fake connector, not `Deribit`, matches the `Bar[]` contract for `getBars`.
