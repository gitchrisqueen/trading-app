/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Helpers for the live-versus-backtest order parity test (issue #90, docs/testing.md "Order parity").
//
// Two ways to run the same bars through the real TradingLogic:
//
//   runSimulated(spec)  the backtest path: engine -> HistoricalDataConnector -> SimBroker.
//   runLive(spec)       the live path: engine -> the real `Deribit` adapter (src/deribit.js) -> the real
//                       `Connection` class of deribit-v2-ws-gitchrisqueen -> a fake `sendMessage`. That is the
//                       network boundary: no socket, no credentials. The adapter's request building and the
//                       library's own JSON-RPC building (`buy`, `sell`, `editOrder`, `cancel_order_by_label`,
//                       `close_position`, `get_open_orders_by_instrument`, `getPosition`) all run.
//
// The fake exchange behind `sendMessage` is the simulated broker (a second instance, one per run), so a live-path
// order that reaches it fills exactly as it would in a backtest. Only the order methods and the order-update and
// position feeds go through the adapter. Market data, the account and the price are read from the replay
// connector in both runs (see "What the live path does not cover" in docs/testing.md).
//
// Each run returns its order actions in one normal form (`normalizeSim`, `normalizeWire`) so the two lists can be
// compared with each other.

// The real class: __mocks__/deribit-v2-ws-gitchrisqueen.js would otherwise replace it, as for every node module
const Connection = jest.requireActual('deribit-v2-ws-gitchrisqueen');
const Deribit = require('../../src/deribit');
const HistoricalDataConnector = require('../../src/backtest/historicalconnector');
const {runBacktest} = require('../../src/backtest/runner');
const {syntheticReplay} = require('./replay-synthetic');

const MINUTE = 60 * 1000;

function replayConnector(s) {
    return new HistoricalDataConnector({instrument: s.instrument,
        timeframes: [s.timeframes.HTF, s.timeframes.ITF, s.timeframes.LTF], replayFrom: s.replayFrom,
        store: s.store});
}

/** The role a label ends in (`<uid>|entry`, `|stop`, `|target`), or '' when it has none. */
function roleOf(label) {
    const parts = String(label).split('|');
    return parts.length > 1 ? parts[parts.length - 1] : '';
}

/**
 * The orders the engine sent the simulated broker, in one normal form. `HistoricalDataConnector` records every
 * order call as `{time, method, args}`.
 *
 * Normalisation (each cannot change a trading result):
 * - reduce-only: SimBroker sends a `|stop` or `|target` label reduce-only whatever the flag says, exactly as the
 *   Deribit adapter does, so both sides are compared on the effective flag (the first parity test pins the rule
 *   in SimBroker, so a drift there fails loudly).
 * - a limit order has a `price` and no `stopPrice`, a stop-market order the reverse, a market order neither:
 *   the simulated broker takes one `price` argument for all three, Deribit takes `price` or `stop_price`.
 * - a close is a market close of the instrument: SimBroker sends a reduce-only market order labelled
 *   `close_position`, Deribit sends `private/close_position` with type `market`.
 * @param {Array<{time: number, method: string, args: Array}>} requests
 * @returns {Array<Object>}
 */
function normalizeSim(requests) {
    return requests.map((r) => {
        if (r.method === 'placeOrder') {
            const [instrument, orderType, size, price, label, reduceOnly] = r.args;
            const m = /^(buy|sell)_(limit|stop_market|market)$/.exec(orderType);
            if (!m) {
                return {time: r.time, action: 'place', unparsed: orderType};
            }
            const role = roleOf(label);
            return {time: r.time, action: 'place', instrument: instrument, side: m[1], type: m[2],
                size: parseFloat(size), price: m[2] === 'limit' ? parseFloat(price) : null,
                stopPrice: m[2] === 'stop_market' ? parseFloat(price) : null, label: label,
                reduceOnly: !!reduceOnly || role === 'stop' || role === 'target'};
        }
        if (r.method === 'cancelByLabel') {
            return {time: r.time, action: 'cancel', label: r.args[0]};
        }
        if (r.method === 'editStopOrder') {
            return {time: r.time, action: 'edit', orderId: r.args[0], size: parseFloat(r.args[1]),
                stopPrice: parseFloat(r.args[2])};
        }
        if (r.method === 'closeOpenPosition') {
            return {time: r.time, action: 'close', instrument: r.args[0], closeType: 'market'};
        }
        return {time: r.time, action: r.method, unparsed: true};
    });
}

/**
 * The JSON-RPC requests the Deribit adapter sent, in the same normal form as `normalizeSim`. Only the requests that
 * change orders are kept: reads (`get_open_orders_by_instrument`, `get_position`) and subscriptions are not order
 * actions.
 * @param {Array<{time: number, method: string, params: Object}>} wire
 * @returns {Array<Object>}
 */
function normalizeWire(wire) {
    const out = [];
    for (const w of wire) {
        const p = w.params || {};
        if (w.method === 'private/buy' || w.method === 'private/sell') {
            out.push({time: w.time, action: 'place', instrument: p.instrument_name,
                side: w.method === 'private/buy' ? 'buy' : 'sell', type: p.type, size: p.amount,
                price: p.type === 'limit' ? p.price : null, stopPrice: p.type === 'stop_market' ? p.stop_price : null,
                label: p.label, reduceOnly: p.reduce_only === true});
        } else if (w.method === 'private/cancel_by_label') {
            out.push({time: w.time, action: 'cancel', label: p.label});
        } else if (w.method === 'private/edit') {
            out.push({time: w.time, action: 'edit', orderId: p.order_id, size: p.amount, stopPrice: p.stop_price});
        } else if (w.method === 'private/close_position') {
            out.push({time: w.time, action: 'close', instrument: p.instrument_name, closeType: p.type});
        }
    }
    return out;
}

/**
 * A real `Connection` whose network boundary (`sendMessage`) is replaced by an exchange backed by the simulated
 * broker of `replay`. The `connected` and `authenticated` flags are set so the library's own checks pass.
 * @param {HistoricalDataConnector} replay
 * @returns {{connection: Connection, wire: Array, sync: function(): Promise<void>}} `wire` is every request, in
 *          order, with the simulated time; `sync` pushes the broker's position into the adapter, as the
 *          `user.changes` channel does live
 */
function fakeExchange(replay) {
    // The test network's host: the live gate (T24) refuses every order to the client's default, www.deribit.com
    const connection = new Connection({key: 'parity-test', secret: 'parity-test', domain: 'test.deribit.com'});
    connection.connected = true;
    connection.authenticated = true;
    const wire = [];
    const ok = (message, result) => ({jsonrpc: '2.0', id: message.id, result: result});
    const fail = (message, error) => ({jsonrpc: '2.0', id: message.id,
        error: {code: 10000, message: String(error && error.message || error)}});

    connection.sendMessage = async (message) => {
        const method = message.method;
        const p = message.params || {};
        wire.push({time: replay.clock.now(), method: method, params: JSON.parse(JSON.stringify(p))});
        switch (method) {
            case 'private/buy':
            case 'private/sell': {
                const side = method === 'private/buy' ? 'buy' : 'sell';
                const price = p.type === 'limit' ? p.price : (p.type === 'stop_market' ? p.stop_price : 0);
                try {
                    await replay.broker.placeOrder(p.instrument_name, `${side}_${p.type}`, p.amount, price, p.label,
                        p.reduce_only === true);
                } catch (error) {
                    return fail(message, error);
                }
                return ok(message, {order: {label: p.label}});
            }
            case 'private/edit': {
                const edited = await replay.broker.editStopOrder(p.order_id, p.amount, p.stop_price);
                return edited === false ? fail(message, 'not_open_order') :
                    ok(message, {order: {order_id: p.order_id}});
            }
            case 'private/cancel_by_label':
                await replay.broker.cancelByLabel(p.label);
                return ok(message, 1);
            case 'private/close_position':
                // HistoricalDataConnector keeps a second close before the next bar from opening a second order
                await replay.closeOpenPosition(p.instrument_name);
                return ok(message, {order: {}});
            case 'private/get_position':
                return ok(message, replay.getPosition());
            case 'private/get_open_orders_by_instrument':
                return ok(message, (await replay.getOpenOrders(p.instrument_name)).result);
            default:
                // Subscriptions: `subscribe` resolves with the channel list
                return ok(message, p.channels || []);
        }
    };

    const sync = async () => {
        const channel = `user.changes.${replay.instrument}.100ms`;
        const position = replay.getPosition();
        await Promise.all(connection.listeners(channel).map((l) => l({positions: [position]})));
    };
    return {connection, wire, sync};
}

/**
 * The connector the engine gets on the live path. Order methods, `getOpenOrders`, `getOrderTypes`, `isLoggedIn`, the
 * position and the order-update subscription go through the real Deribit adapter. Everything else (market data,
 * the account, the price, the instrument list) is read from the replay connector.
 */
class LiveWiredConnector {
    constructor(replay) {
        this.replay = replay;
        this.exchange = fakeExchange(replay);
        this.adapter = new Deribit(this.exchange.connection, false);
        this.clock = replay.clock;
    }

    async init() {
        await this.replay.init();
    }

    getInstruments() {
        return this.replay.getInstruments();
    }

    getInstrumentSpec(instrument) {
        return this.replay.getInstrumentSpec(instrument);
    }

    getCurrentPriceStored(instrument) {
        return this.replay.getCurrentPriceStored(instrument);
    }

    getAccountTotalBTC() {
        return this.replay.getAccountTotalBTC();
    }

    getAccountTotal(currency) {
        return this.replay.getAccountTotal(currency);
    }

    async getBars(...args) {
        return this.replay.getBars(...args);
    }

    async subscribeBars(...args) {
        return this.replay.subscribeBars(...args);
    }

    async setupPositionSubscriptions(instrument) {
        await this.replay.setupPositionSubscriptions(instrument);
        await this.adapter.setupPositionSubscriptions(instrument);
    }

    async subscribeOrderUpdates(instrument, onCallback) {
        await this.adapter.subscribeOrderUpdates(instrument, onCallback);
        const channel = `user.orders.${instrument}.100ms`;
        // The simulated broker delivers an update by awaiting the engine's callback. Here the update goes onto the
        // channel the adapter listens on, the position first (the exchange's `user.changes`), and the callbacks are
        // awaited the same way, so the broker's same-bar leg rule sees the legs the engine placed.
        await this.replay.subscribeOrderUpdates(instrument, async (orders) => {
            await this.exchange.sync();
            await Promise.all(this.exchange.connection.listeners(channel).map((l) => l(orders)));
        });
    }

    getOrderTypes() {
        return this.adapter.getOrderTypes();
    }

    isLoggedIn() {
        return this.adapter.isLoggedIn();
    }

    getPosition() {
        return this.adapter.getPosition();
    }

    getInitialPosition(instrument) {
        return this.adapter.getInitialPosition(instrument);
    }

    getOpenOrders(instrument) {
        return this.adapter.getOpenOrders(instrument);
    }

    placeOrder(...args) {
        return this.adapter.placeOrder(...args);
    }

    cancelByLabel(label) {
        return this.adapter.cancelByLabel(label);
    }

    editStopOrder(...args) {
        return this.adapter.editStopOrder(...args);
    }

    closeOpenPosition(instrument) {
        return this.adapter.closeOpenPosition(instrument);
    }
}

async function quiet(fn) {
    // The engine reports unprotected positions and failed events on the console; keep the test output quiet
    if (process.env.PARITY_DEBUG) {
        return fn();
    }
    const spies = ['log', 'error', 'warn'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
    try {
        return await fn();
    } finally {
        spies.forEach((spy) => spy.mockRestore());
    }
}

/**
 * Run a scenario on the backtest path.
 * @param {{replay: Object, params?: Object, prepare?: function(HistoricalDataConnector)}} spec `replay` is
 *        `{store, replayFrom, timeframes, instrument}` as `syntheticReplay` returns it; `prepare` may seed the
 *        broker before the first bar (an existing position, for example); on the live path `mutateAdapter` may
 *        change the adapter instance (the parity test uses it to prove the comparison catches a regression)
 * @returns {Promise<{actions: Array, result: Object, connector: HistoricalDataConnector}>}
 */
async function runSimulated(spec) {
    const connector = replayConnector(spec.replay);
    if (spec.prepare) {
        await spec.prepare(connector);
    }
    const result = await quiet(() => runBacktest({connector: connector, timeframes: spec.replay.timeframes,
        params: spec.params}));
    if (connector.fatalError) {
        throw connector.fatalError;
    }
    return {actions: normalizeSim(connector.requests), result: result, connector: connector};
}

/**
 * Run the same scenario on the live path: the engine on the Deribit adapter, the adapter on a fake network.
 * @returns {Promise<{actions: Array, result: Object, connector: HistoricalDataConnector, wire: Array}>}
 */
async function runLive(spec) {
    const TradingLogic = require('../../src/tradinglogic');
    const replay = replayConnector(spec.replay);
    if (spec.prepare) {
        await spec.prepare(replay);
    }
    const live = new LiveWiredConnector(replay);
    if (spec.mutateAdapter) {
        spec.mutateAdapter(live.adapter);
    }
    const params = Object.assign({instrument: replay.instrument, timeframePreset: spec.replay.timeframes},
        spec.params);
    const result = await quiet(() => runBacktest({connector: replay,
        engineFactory: () => new TradingLogic(live, false, {clock: replay.clock, backtest: true, params: params})}));
    if (replay.fatalError) {
        throw replay.fatalError;
    }
    return {actions: normalizeWire(live.exchange.wire), result: result, connector: replay,
        wire: live.exchange.wire, live: live};
}

/**
 * The first place two action lists differ, for a failure message that names it.
 * @returns {null|{index: number, simulated: Object, live: Object, simulatedCount: number, liveCount: number}}
 */
function firstDifference(simulated, live) {
    const n = Math.max(simulated.length, live.length);
    for (let i = 0; i < n; i++) {
        if (JSON.stringify(simulated[i]) !== JSON.stringify(live[i])) {
            return {index: i, simulated: simulated[i], live: live[i], simulatedCount: simulated.length,
                liveCount: live.length};
        }
    }
    return null;
}

/** One line of counts per action kind and order type, for choosing a scenario seed. */
function summarizeActions(actions) {
    const out = {};
    for (const a of actions) {
        const key = a.action + (a.type ? `:${a.type}` : '');
        out[key] = (out[key] || 0) + 1;
    }
    return Object.keys(out).sort().map((k) => `${k} ${out[k]}`).join(', ');
}

module.exports = {firstDifference, summarizeActions, runSimulated, runLive, normalizeSim, normalizeWire,
    fakeExchange, LiveWiredConnector, syntheticReplay, MINUTE};
