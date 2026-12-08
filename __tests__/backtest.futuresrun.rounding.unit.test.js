/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Issue #521: every order price of a CME futures run reaches the broker on the root's tick grid (ES and NQ 0.25,
 * GC 0.10), and any rounding goes the trader's conservative way: a buy limit down, a sell limit up, a buy stop up
 * and a sell stop down (a stop moves away from the market). One pin per order type per root: the limit entry, the
 * stop, the target, the confirmation entry and the gap entry (the first hour is a report column, not an order).
 * Synthetic fixtures only (the scenario of cme-scenario.js); no network and no real CME data.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const {normaliseConfig, runFromConfig} = require('../scripts/backtest/run');
const futuresRun = require('../src/backtest/futuresrun');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {warmupStart} = require('../src/backtest/runner');
const SimBroker = require('../src/backtest/simbroker');
const TradingLogic = require('../src/tradinglogic');
const exits = require('../src/engine/exits');
const {PRODUCTS} = require('../src/backtest/cmecontracts');
const {TIMEFRAMES} = require('./fixtures/backtest-scenario');
const {writeCmeScenario} = require('./fixtures/cme-scenario');

const ROOTS = ['ES', 'NQ', 'GC'];
const CLEAN_GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const TYPES = {buy_limit: 'buy_limit', sell_limit: 'sell_limit', buy_stop: 'buy_stop_market',
    sell_stop: 'sell_stop_market', buy_market: 'buy_market', sell_market: 'sell_market'};

let dir;
const fixtures = {};

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'futures-rounding-'));
    for (const root of ROOTS) fixtures[root] = writeCmeScenario(path.join(dir, `cme-${root}`), {root});
});

afterAll(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

function config(root, extra = {}) {
    const fx = fixtures[root];
    return normaliseConfig(Object.assign({cmeFutures: {dataset: fx.dataset, root, feePerSideUsd: 2.30},
        from: fx.from, to: fx.to, timeframes: TIMEFRAMES, broker: {fillRule: 'trade_through', slippageTicks: 2},
        startingEquity: 1000000, contextRules: 'legacy', stopBufferAtr: 0}, extra));
}

/** The connector of a run on the root, before its first bar (what the engine's orders go through). */
function connectorOf(root) {
    const c = config(root);
    const range = futuresRun.loadRange(warmupStart(Date.parse(c.from), c.timeframes,
        HistoricalDataConnector.VENUES.cme));
    return futuresRun.prepare({dataset: c.cmeFutures.dataset, root, loadFrom: range.loadFrom,
        replayFrom: Date.parse(c.from), replayTo: Date.parse(c.to),
        timeframes: [c.timeframes.HTF, c.timeframes.ITF, c.timeframes.LTF], broker: c.broker, feePerSideUsd: 2.30,
        equityUsd: 1000000, scoreMode: c.scoreMode}).connector;
}

// Engine prices that sit between two ticks of every root (0.25 and 0.10): 101.13 is 0.13 over 101.00
const OFF = 101.13;

/** The tick-grid neighbours of OFF in the engine's space, per root. */
const NEIGHBOURS = {ES: {down: 101, up: 101.25}, NQ: {down: 101, up: 101.25}, GC: {down: 101.1, up: 101.2}};

describe.each(ROOTS)('%s: every order price reaches the broker on the tick grid', (root) => {
    const tick = PRODUCTS[root].tickSize;
    const near = NEIGHBOURS[root];
    let connector;
    let size;

    beforeEach(() => {
        connector = connectorOf(root);
        size = PRODUCTS[root].pointValue;
    });

    /** The prices the broker got, as raw (the connector's requests are recorded after the conversion). */
    const sent = () => connector.requests.filter((r) => r.method === 'placeOrder').map((r) => r.args);
    const raw = (engine) => connector.toFillPrice(engine);

    test('limit entry: a buy limit is rounded down, a sell limit up, and none is refused', async () => {
        await connector.placeOrder(connector.instrument, TYPES.buy_limit, size, OFF, 'u1|entry');
        await connector.placeOrder(connector.instrument, TYPES.sell_limit, size, OFF, 'u2|entry');
        expect(connector.rejections).toEqual([]);
        expect(sent().map((a) => a[3])).toEqual([raw(near.down), raw(near.up)]);
        for (const a of sent()) expect(SimBroker.isOnGrid(a[3], tick)).toBe(true);
    });

    test('stop: a buy stop is rounded up, a sell stop down (away from the market), placed or edited', async () => {
        await connector.placeOrder(connector.instrument, TYPES.sell_stop, size, OFF, 'u1|stop', true);
        await connector.placeOrder(connector.instrument, TYPES.buy_stop, size, OFF, 'u2|stop', true);
        expect(connector.rejections).toEqual([]);
        expect(sent().map((a) => a[3])).toEqual([raw(near.down), raw(near.up)]);
        const [sell, buy] = [...connector.broker._orders.values()];
        // An edit of a resting stop goes the same way, and is taken, where an off-grid edit was silently refused
        expect(await connector.editStopOrder(sell.order_id, size, OFF - 0.5)).toBe(true);
        expect(await connector.editStopOrder(buy.order_id, size, OFF - 0.5)).toBe(true);
        for (const o of [sell, buy]) expect(SimBroker.isOnGrid(o.stop_price, tick)).toBe(true);
        expect(sell.stop_price).toBe(raw(roundDown(OFF - 0.5, tick)));
        expect(buy.stop_price).toBe(raw(roundUp(OFF - 0.5, tick)));
    });

    test('target: a reduce-only sell limit is rounded up, a buy limit down', async () => {
        await connector.placeOrder(connector.instrument, TYPES.sell_limit, size, OFF, 'u1|target', true);
        await connector.placeOrder(connector.instrument, TYPES.buy_limit, size, OFF, 'u2|target', true);
        expect(connector.rejections).toEqual([]);
        expect(sent().map((a) => a[3])).toEqual([raw(near.up), raw(near.down)]);
    });

    test('confirmation entry: a market order; its stop, target and breakeven stop are on the grid', async () => {
        const close = OFF;
        const bo = bracket('buy', {entry: 105, stop: 100.03, target: 112.07});
        const plan = Object.assign({}, planParams(), {entryMode: 'confirmation'});
        const market = {tick, atr: 0, orderTypes: {buymarket: TYPES.buy_market, sellmarket: TYPES.sell_market},
            confirmEntry: () => ({price: close, time: 1})};
        expect(exits.applySpecPlan(bo, plan, market)).toBe(bo);
        expect(bo.entry.orderType).toBe(TYPES.buy_market);
        for (const price of [bo.stop.price, bo.target.price]) expect(SimBroker.isOnGrid(price, tick)).toBe(true);
        await connector.placeOrder(connector.instrument, TYPES.buy_market, size, bo.entry.price, 'u1|entry');
        await connector.placeOrder(connector.instrument, TYPES.sell_stop, size, bo.stop.price, 'u1|stop', true);
        // The breakeven edit puts the stop on the bar's close: off the grid it is rounded away from the market
        const stop = [...connector.broker._orders.values()][1];
        expect(await connector.editStopOrder(stop.order_id, size, bo.entry.price)).toBe(true);
        expect(stop.stop_price).toBe(raw(near.down));
        expect(connector.rejections).toEqual([]);
    });

    test('gap entry: a market order planned from the RTH open; the same legs are on the grid', async () => {
        const open = OFF + 3;
        const bo = bracket('sell', {entry: 109, stop: 120.01, target: 80.03});
        const plan = Object.assign({}, planParams(), {entryMode: 'confirmation'});
        const market = {tick, atr: 0, orderTypes: {buymarket: TYPES.buy_market, sellmarket: TYPES.sell_market},
            confirmEntry: () => ({price: open, time: 1})};
        expect(exits.applySpecPlan(bo, plan, market)).toBe(bo);
        expect(bo.entry.orderType).toBe(TYPES.sell_market);
        for (const price of [bo.stop.price, bo.target.price]) expect(SimBroker.isOnGrid(price, tick)).toBe(true);
        await connector.placeOrder(connector.instrument, TYPES.sell_market, size, bo.entry.price, 'u1|entry');
        await connector.placeOrder(connector.instrument, TYPES.buy_stop, size, bo.stop.price, 'u1|stop', true);
        await connector.placeOrder(connector.instrument, TYPES.buy_limit, size, bo.target.price, 'u1|target', true);
        const stop = [...connector.broker._orders.values()][1];
        // A short's breakeven stop on the open: off the grid it goes up, away from the market
        expect(await connector.editStopOrder(stop.order_id, size, bo.entry.price)).toBe(true);
        expect(stop.stop_price).toBe(raw(roundUp(open, tick)));
        expect(connector.rejections).toEqual([]);
    });

    test('an edit of an unknown order, and a price that is not a number, pass through to the broker\'s own answer',
        async () => {
            expect(await connector.editStopOrder('SIM-404', size, OFF)).toBe(false);
            expect(connector._onTick(TYPES.buy_limit, 'n/a')).toBe('n/a');
            expect(connector._onTick(TYPES.buy_market, OFF)).toBe(OFF);
        });

    test('the connector counts the orders it moved, by part of the bracket (issue #528)', async () => {
        expect(connector.rounded).toEqual({limit: 0, stop: 0, target: 0, stop_edit: 0, other: 0});
        await connector.placeOrder(connector.instrument, TYPES.buy_limit, size, OFF, 'u1|entry');
        await connector.placeOrder(connector.instrument, TYPES.sell_stop, size, OFF, 'u1|stop', true);
        await connector.placeOrder(connector.instrument, TYPES.sell_limit, size, OFF, 'u1|target', true);
        await connector.placeOrder(connector.instrument, TYPES.sell_limit, size, OFF, 'u1|partial', true);
        const stop = [...connector.broker._orders.values()][1];
        expect(await connector.editStopOrder(stop.order_id, size, OFF - 0.5)).toBe(true);
        expect(connector.rounded).toEqual({limit: 1, stop: 1, target: 1, stop_edit: 1, other: 1});
    });

    test('a market order, a price already on the grid and an unknown order are not counted', async () => {
        await connector.placeOrder(connector.instrument, TYPES.buy_market, size, OFF, 'u1|entry');
        await connector.placeOrder(connector.instrument, TYPES.buy_limit, size, near.down, 'u2|entry');
        await connector.placeOrder(connector.instrument, TYPES.sell_stop, size, near.up, 'u2|stop', true);
        await connector.editStopOrder('SIM-404', size, OFF);
        expect(connector.rounded).toEqual({limit: 0, stop: 0, target: 0, stop_edit: 0, other: 0});
    });

    test('a market order and an order already on the grid are sent as they are', async () => {
        await connector.placeOrder(connector.instrument, TYPES.buy_limit, size, near.down, 'u1|entry');
        await connector.placeOrder(connector.instrument, TYPES.sell_stop, size, near.up, 'u1|stop', true);
        expect(sent().map((a) => a[3])).toEqual([raw(near.down), raw(near.up)]);
    });
});

describe.each(ROOTS)('a %s run whose engine prices on a finer grid than the root\'s', (root) => {
    // The engine is made to round with a 0.05 tick, so its stop (one tick past the line) is off every root's grid
    const trial = () => ({family: 'rounding', purpose: 'unit test', writer: 'w', trialsDir: path.join(dir, 'trials'),
        git: CLEAN_GIT});

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('the broker is given grid prices only: no off-grid refusal in the run',
        async () => {
            const spy = jest.spyOn(TradingLogic.prototype, 'getTickSize').mockReturnValue(0.05);
            const result = await runFromConfig(config(root, {stopBufferTicks: 1}),
                {trial: trial(), out: path.join(dir, 'runs'), runId: `fine-${root}`});
            const requests = JSON.parse(fs.readFileSync(path.join(result.dir, 'requests.json'), 'utf8'));
            const placed = requests.filter((r) => r.method === 'placeOrder');
            expect(placed.length).toBeGreaterThanOrEqual(3);
            for (const r of placed) expect(SimBroker.isOnGrid(r.args[3], PRODUCTS[root].tickSize)).toBe(true);
            expect(spy).toHaveBeenCalled();
            expect(result.manifest.summary.refusals.total).toBe(0);
            expect(result.manifest.summary.refusals.by_reason.off_grid).toBe(0);
            // The engine's stops were off the root's grid and were moved: the summary says how many (issue #528)
            const rounded = result.manifest.summary.rounded;
            expect(Object.keys(rounded)).toEqual(['limit', 'stop', 'target', 'stop_edit', 'other']);
            expect(rounded.stop + rounded.stop_edit).toBeGreaterThan(0);
        });

    test('without the rounding the same run fails OFF_GRID (the gate of issue #495 still stands)', async () => {
        jest.spyOn(TradingLogic.prototype, 'getTickSize').mockReturnValue(0.05);
        jest.spyOn(futuresRun.FuturesConnector.prototype, '_onTick').mockImplementation((type, price) => price);
        await expect(runFromConfig(config(root, {stopBufferTicks: 1}),
            {trial: trial(), out: path.join(dir, 'runs'), runId: `fine-off-${root}`}))
            .rejects.toMatchObject({name: 'FuturesRunError', code: 'OFF_GRID'});
    });
});

function roundDown(price, tick) {
    return exits.roundToTick(price, tick, 'down');
}

function roundUp(price, tick) {
    return exits.roundToTick(price, tick, 'up');
}

/** The exit parameters applySpecPlan reads, with a stop buffer of 0 ticks and the plan's own 3R target. */
function planParams() {
    return {entryMode: 'limit', entryOffsetTicks: 0, stopBufferTicks: 0, stopBufferAtr: 0, exitPlan: 'plan1',
        breakevenAtR: null, takeProfitAtR: null};
}

/** A bracket on zone lines, in the shape tradePlan.buildTradeOrder returns. */
function bracket(direction, {entry, stop, target}) {
    return {direction, entry: {price: entry, orderType: 'limit'}, stop: {price: stop}, target: {price: target}};
}
