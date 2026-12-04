/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// V08b (issue #148): the partial target (`partialTarget`), off by default (docs/exit-engineering.md). The pure rules
// in src/engine/exits.js, then the order side in the TradeManager, which TradingLogic uses: the partial leg and the
// final target are reduce_only and together never exceed the position; after the partial fill the stop is cut to the
// position (and moved to breakeven when the setting says so), never left larger than it; a stop fill cancels both
// target legs; a final target fill cancels the stop; a rejected or partly filled partial leg; the partial and the stop
// on the same bar; a restart; the labels. Then the trade log (one trade, two exit fills) and a synthetic replay.

const exits = require('../src/engine/exits');
const {createParams, DEFAULT_PARAMS} = require('../src/engine/params');
const TradingLogic = require('../src/tradinglogic');
const StrategyEngine = require('../src/engine/strategyengine');
const {runBacktest, hashJson} = require('../src/backtest/runner');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {buildTradeLog} = require('../src/backtest/tradelog');
const {normaliseConfig, engineParams, resolveCosts} = require('../scripts/backtest/run');
const {scenario, scenarioStore, warmupSentinel, toStore, PathBuilder, TIMEFRAMES, INSTRUMENT: BT_INSTRUMENT} =
    require('./fixtures/backtest-scenario');
const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, LTF: H_LTF} = require('./fixtures/harness');

const p = (overrides) => createParams(overrides);
const MIN = 60000;
const NO_BUFFER = {stopBufferTicks: 0, stopBufferAtr: 0};
// The research default fixed in docs/exit-engineering.md
const PT = Object.freeze({atR: 1, fraction: 0.5, breakeven: true});
const ON = {partialTarget: PT};

// ---------------------------------------------------------------------------------------------------------------
// Parameters and the run config: off by default, and off means exactly what master had
// ---------------------------------------------------------------------------------------------------------------

describe('parameters', () => {
    test('off by default: no partialTarget key in the defaults; missing or null is off', () => {
        expect(Object.prototype.hasOwnProperty.call(DEFAULT_PARAMS, 'partialTarget')).toBe(false);
        expect(exits.partialTarget(p())).toBeNull();
        expect(exits.partialTarget(p({partialTarget: null}))).toBeNull();
        expect(exits.partialTarget(p(ON))).toEqual(PT);
        expect(() => exits.assertExitRules(p({partialTarget: null}), false)).not.toThrow();
    });

    test.each([
        [{partialTarget: 1}, /partialTarget must be null \(off\) or an object/],
        [{partialTarget: [1, 0.5, true]}, /partialTarget must be null \(off\) or an object/],
        [{partialTarget: {atR: 1, fraction: 0.5}}, /needs exactly the keys/],
        [{partialTarget: {atR: 1, fraction: 0.5, breakeven: true, extra: 1}}, /needs exactly the keys/],
        [{partialTarget: {atR: 0, fraction: 0.5, breakeven: true}}, /atR must be a number above 0/],
        [{partialTarget: {atR: '1', fraction: 0.5, breakeven: true}}, /atR must be a number above 0/],
        [{partialTarget: {atR: 1, fraction: 0, breakeven: true}}, /fraction must be above 0 and below 1/],
        [{partialTarget: {atR: 1, fraction: 1, breakeven: true}}, /fraction must be above 0 and below 1/],
        [{partialTarget: {atR: 1, fraction: 0.5, breakeven: 'yes'}}, /breakeven must be true or false/],
        [{partialTarget: {atR: 3, fraction: 0.5, breakeven: true}}, /below the plan's take-profit level \(3R\)/],
        [{exitPlan: 'plan2', partialTarget: {atR: 2, fraction: 0.5, breakeven: true}}, /\(2R\)/],
        [{takeProfitAtR: 1, partialTarget: PT}, /\(1R\)/],
        [{exitRules: 'legacy', partialTarget: PT}, /partialTarget needs exitRules 'spec'/]
    ])('%j is refused', (overrides, message) => {
        expect(() => exits.assertExitRules(p(overrides), true)).toThrow(message);
    });

    test('accepted: Plan #1, Plan #2 below its 2R, the opposing-zone plan at any level, live too', () => {
        for (const o of [ON, {exitPlan: 'plan2', partialTarget: PT},
            {exitPlan: 'zone_target', partialTarget: {atR: 5, fraction: 0.25, breakeven: false}}]) {
            expect(() => exits.assertExitRules(p(o), false)).not.toThrow();
            expect(() => new StrategyEngine(o)).not.toThrow();
        }
        expect(() => new StrategyEngine({exitRules: 'legacy', partialTarget: PT}, {backtest: true}))
            .toThrow(/partialTarget needs exitRules 'spec'/);
    });
});

describe('run config (default-off rule)', () => {
    const base = {data: {manifest: 'm.json'}, from: '2024-01-01', to: '2024-02-01'};
    // Recorded on master at 3180696 without V08a, and unchanged since (engine.exits.v08a.unit.test.js pins the same
    // two values): the same formula as trialInput's paramHash
    const MASTER_CONFIG_HASH = '4474fec3ea9d9d74aa456a3942e32994e1c4ed79e80551551ce5ebcc2be1abe2';
    const MASTER_PARAM_HASH = '383fcc92c8b9249c431c5d34061684007be0275a532dfa6bb05cf633c5cb2558';
    const paramHash = (c) => hashJson({instrument: c.instrument, venue: c.venue, timeframes: c.timeframes,
        params: createParams(engineParams(c)), costs: resolveCosts(c)});

    test('a config without the key, or with partialTarget null, hashes as on master', () => {
        for (const raw of [base, Object.assign({partialTarget: null}, base)]) {
            const c = normaliseConfig(raw);
            expect(c).not.toHaveProperty('partialTarget');
            expect(engineParams(c)).not.toHaveProperty('partialTarget');
            expect(createParams(engineParams(c))).not.toHaveProperty('partialTarget');
            expect(hashJson(c)).toBe(MASTER_CONFIG_HASH);
            expect(paramHash(c)).toBe(MASTER_PARAM_HASH);
        }
    });

    test('the setting is written into the config and the engine parameters, and changes both hashes', () => {
        const c = normaliseConfig(Object.assign({partialTarget: PT}, base));
        expect(c.partialTarget).toEqual(PT);
        expect(engineParams(c).partialTarget).toEqual(PT);
        expect(createParams(engineParams(c)).partialTarget).toEqual(PT);
        expect(hashJson(c)).not.toBe(MASTER_CONFIG_HASH);
        expect(paramHash(c)).not.toBe(MASTER_PARAM_HASH);
    });

    test.each([
        [{partialTarget: {atR: 1, fraction: 2, breakeven: true}}, /Config partialTarget.fraction must be/],
        [{partialTarget: {atR: 1}}, /Config partialTarget needs exactly the keys/],
        [{exitRules: 'legacy', partialTarget: PT}, /needs exitRules 'spec'/],
        [{strategy: 'tsmom', partialTarget: PT}, /applies to the zones strategy only/]
    ])('%j is refused', (extra, message) => {
        expect(() => normaliseConfig(Object.assign({}, base, extra))).toThrow(message);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Pure rules
// ---------------------------------------------------------------------------------------------------------------

describe('partial leg (pure)', () => {
    const BUY = {direction: 'buy', entry: 10000, stop: 9900, target: 10300, filled: 30};
    const SELL = {direction: 'sell', entry: 10000, stop: 10100, target: 9700, filled: 30};

    test('price at atR x risk from the entry, amount the fraction rounded down to the size step', () => {
        expect(exits.partialLeg(BUY, p(ON), 0.5, 10)).toEqual({price: 10100, amount: 10, rest: 20});
        expect(exits.partialLeg(SELL, p(ON), 0.5, 10)).toEqual({price: 9900, amount: 10, rest: 20});
        expect(exits.partialLeg(Object.assign({}, BUY, {filled: 40}), p(ON), 0.5, 10))
            .toEqual({price: 10100, amount: 20, rest: 20});
    });

    test('rounded toward the entry to the tick: down for a buy, up for a sell', () => {
        // Risk 99.5: 1R is 10099.5, on a tick of 1 that is 10099 (buy) and, mirrored, 9901 (sell)
        expect(exits.partialLeg(Object.assign({}, BUY, {stop: 9900.5}), p(ON), 1, 10).price).toBe(10099);
        expect(exits.partialLeg(Object.assign({}, SELL, {stop: 10099.5}), p(ON), 1, 10).price).toBe(9901);
    });

    test('the two target legs together are always the filled amount, never more', () => {
        for (const filled of [20, 30, 50, 70, 110, 1230]) {
            for (const fraction of [0.1, 0.25, 0.5, 0.75, 0.9]) {
                const leg = exits.partialLeg(Object.assign({}, BUY, {filled: filled}),
                    p({partialTarget: {atR: 1, fraction: fraction, breakeven: true}}), 0.5, 10);
                if (leg !== null) {
                    expect(leg.amount + leg.rest).toBe(filled);
                    expect(leg.amount % 10).toBe(0);
                    expect(leg.amount).toBeGreaterThan(0);
                    expect(leg.rest).toBeGreaterThan(0);
                }
            }
        }
    });

    test('null: off, too small to split, or the final target not beyond the partial price', () => {
        expect(exits.partialLeg(BUY, p(), 0.5, 10)).toBeNull();
        expect(exits.partialLeg(Object.assign({}, BUY, {filled: 10}), p(ON), 0.5, 10)).toBeNull();
        expect(exits.partialLeg(Object.assign({}, BUY, {filled: 10}),
            p({partialTarget: {atR: 1, fraction: 0.9, breakeven: true}}), 0.5, 10)).toBeNull();
        expect(exits.partialLeg(Object.assign({}, BUY, {target: 10100}), p({exitPlan: 'zone_target',
            partialTarget: PT}), 0.5, 10)).toBeNull();
        expect(exits.partialLeg(Object.assign({}, SELL, {target: 9950}), p({exitPlan: 'zone_target',
            partialTarget: PT}), 0.5, 10)).toBeNull();
        expect(exits.partialLeg(Object.assign({}, BUY, {stop: 10000}), p(ON), 0.5, 10)).toBeNull();
        expect(exits.partialLeg(BUY, p(ON), 0.5, 0)).toBeNull();
    });
});

describe('stop after the partial (pure)', () => {
    const t = (o) => Object.assign({direction: 'buy', entry: 10000, currentStop: 9900, price: 10100}, o);

    test('breakeven on: the entry, when it moves the stop toward profit and stays clear of price', () => {
        expect(exits.stopAfterPartial(t({}), p(ON), 0.5)).toEqual({stop: 10000,
            reason: 'breakeven after the partial target'});
        expect(exits.stopAfterPartial(t({direction: 'sell', currentStop: 10100, price: 9900}), p(ON), 0.5).stop)
            .toBe(10000);
    });

    test('otherwise the stop stays where it is', () => {
        const keep = {stop: 9900, reason: 'size only'};
        expect(exits.stopAfterPartial(t({}), p({partialTarget: Object.assign({}, PT, {breakeven: false})}), 0.5))
            .toEqual(keep);
        expect(exits.stopAfterPartial(t({}), p(), 0.5)).toEqual(keep);
        // Price within minStopDistanceTicks (2 ticks) of the entry, or at it, or past it
        expect(exits.stopAfterPartial(t({price: 10000.5}), p(ON), 0.5)).toEqual(keep);
        expect(exits.stopAfterPartial(t({price: 10000}), p(ON), 0.5)).toEqual(keep);
        expect(exits.stopAfterPartial(t({price: 9990}), p(ON), 0.5)).toEqual(keep);
        // Already at or beyond the entry (a trail moved it): never loosened
        expect(exits.stopAfterPartial(t({currentStop: 10050}), p(ON), 0.5)).toEqual({stop: 10050,
            reason: 'size only'});
        expect(exits.stopAfterPartial(t({price: NaN}), p(ON), 0.5)).toEqual(keep);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// The order side: an exchange fake whose stop edits change size and price, like Deribit's `private/edit`
// ---------------------------------------------------------------------------------------------------------------

const ORDER_TYPES = {
    buylimit: 'buy_limit', buystopmarket: 'buy_stop_market', selllimit: 'sell_limit',
    sellstopmarket: 'sell_stop_market', buymarket: 'buy_market', sellmarket: 'sell_market'
};
const INSTRUMENT = 'BTC-TEST';
const LTF = '1';
const T = 1700000100000;
const UID = 'S:9900|E:10000|T:10300|1700000000|1700000100';

/** Resting orders by label, a position, a settable price. `editMode`: 'ok' (resolves, as Deribit's adapter does),
 * 'false' (resolves false, as SimBroker does on a refused edit), 'throw', or 'silent' (resolves and changes
 * nothing: an adapter that drops a failed edit). */
function exchange() {
    const x = {
        price: 10000,
        position: {size: 0, leverage: 1, floating_profit_loss: 0},
        live: new Map(),
        editMode: 'ok',
        failPlace: new Set(),
        failCancel: new Set(),
        onMarket: null,
        getOrderTypes: jest.fn(() => ORDER_TYPES),
        placeOrder: jest.fn((instrument, orderType, amount, price, label) => {
            const role = label.split('|').pop();
            if (x.failPlace.has(role)) {
                return Promise.reject(new Error(`rejected ${role}`));
            }
            const o = {label, direction: orderType.split('_')[0], amount, order_id: label, price};
            if (/stop_market$/.test(orderType)) {
                o.stop_price = price;
            }
            if (!/_market$/.test(orderType) || /stop_market$/.test(orderType)) {
                x.live.set(label, o);
            } else if (x.onMarket) {
                x.onMarket(o);
            }
            return Promise.resolve();
        }),
        cancelByLabel: jest.fn((label) => {
            if (x.failCancel.has(label.split('|').pop())) {
                return Promise.resolve(false);
            }
            x.live.delete(label);
            return Promise.resolve(true);
        }),
        editStopOrder: jest.fn((orderId, amount, stopPrice) => {
            if (x.editMode === 'throw') {
                return Promise.reject(new Error('edit rejected'));
            }
            if (x.editMode === 'false') {
                return Promise.resolve(false);
            }
            const o = x.live.get(orderId);
            if (o && x.editMode === 'ok') {
                o.stop_price = stopPrice;
                o.amount = amount;
            }
            return Promise.resolve();
        }),
        getOpenOrders: jest.fn(() => Promise.resolve({result: [...x.live.values()]})),
        getPosition: jest.fn(() => x.position),
        closeOpenPosition: jest.fn(() => {
            x.position = {size: 0, leverage: 1, floating_profit_loss: 0};
            return Promise.resolve(true);
        }),
        getCurrentPriceStored: jest.fn(() => x.price),
        isLoggedIn: jest.fn(() => true),
        getAccountTotalBTC: jest.fn(() => 1)
    };
    return x;
}

function engine(x, params, size = 30) {
    const clock = {t: T};
    const tl = new TradingLogic(x, false, {params: Object.assign({}, params), clock: {now: () => clock.t}});
    tl.LTF = LTF;
    tl.insturmentTimeframeMap = new Map([[LTF, INSTRUMENT]]);
    tl.bracketReleaseGraceMs = 0;
    tl.closedBars = [];
    tl.getClosedBars = () => tl.closedBars;
    jest.spyOn(tl, 'getBracketTradeSize').mockReturnValue({size: size, reason: null});
    tl.testClock = clock;
    return tl;
}

const at = (x, size) => {
    x.position = {size: size, leverage: 1, floating_profit_loss: 0};
};
const leg = (x, role) => x.live.get(UID + '|' + role);
const placed = (x, role) => x.placeOrder.mock.calls.filter((c) => c[4] === UID + '|' + role);
const cancelled = (x) => x.cancelByLabel.mock.calls.map((c) => c[0].split('|').pop());
const update = (role, state, filled, amount = filled) => ({label: UID + '|' + role, order_state: state,
    filled_amount: filled, amount: amount, direction: role === 'entry' ? 'buy' : 'sell'});

/** Place the buy bracket and fill its entry fully (the exchange removes it), with the position open. */
async function filled(tl, x, amount = 30) {
    await tl.placeBracketOrder(UID, tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 9900, 10000,
        10300, {freshness: 3, strength: 2, time: 2, profitZone: 3}));
    at(x, amount);
    x.live.delete(UID + '|entry');
    await tl.handleOrderUpdates([update('entry', 'filled', amount)]);
}

/** The partial leg fills (the exchange removes it) at +1R; the position is what is left. */
async function partialFills(tl, x, amount = 10, left = 20, state = 'filled') {
    x.price = 10100;
    at(x, left);
    if (state === 'filled') {
        x.live.delete(UID + '|ptgt');
    }
    await tl.handleOrderUpdates([update('ptgt', state, amount, 10)]);
}

describe('placing the legs', () => {
    let alert;
    beforeEach(() => {
        alert = jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => alert.mockRestore());

    test('stop for the whole fill; partial and final target reduce_only, together the fill, partial first',
        async () => {
        const x = exchange();
        const tl = engine(x, ON);
        await filled(tl, x);
        const legs = x.placeOrder.mock.calls.filter((c) => c[5] === true).map((c) => [c[4].split('|').pop(), c[1],
            c[2], c[3]]);
        expect(legs).toEqual([['stop', 'sell_stop_market', 30, 9900], ['ptgt', 'sell_limit', 10, 10100],
            ['target', 'sell_limit', 20, 10300]]);
        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
        expect(tl.tradeManager._armedAmounts.get(UID)).toBe(30);
    });

    test('a sell bracket: buy legs, the partial at -1R', async () => {
        const x = exchange();
        const tl = engine(x, ON);
        const SUID = 'S:10100|E:10000|T:9700|1700000000|1700000100';
        await tl.placeBracketOrder(SUID, tl.createCompleteBracketOrder(tl.getBracketOrderBlank().SELL, 10100, 10000,
            9700, {freshness: 3, strength: 2, time: 2, profitZone: 3}));
        at(x, -30);
        x.live.delete(SUID + '|entry');
        await tl.handleOrderUpdates([{label: SUID + '|entry', order_state: 'filled', filled_amount: 30, amount: 30,
            direction: 'sell'}]);
        const legs = x.placeOrder.mock.calls.filter((c) => c[5] === true).map((c) => [c[4].split('|').pop(), c[1],
            c[2], c[3]]);
        expect(legs).toEqual([['stop', 'buy_stop_market', 30, 10100], ['ptgt', 'buy_limit', 10, 9900],
            ['target', 'buy_limit', 20, 9700]]);
    });

    test('too small to split: the bracket as without the setting (one target for the whole fill)', async () => {
        const x = exchange();
        const tl = engine(x, ON, 10);
        await filled(tl, x, 10);
        expect(placed(x, 'ptgt')).toEqual([]);
        expect(placed(x, 'target').map((c) => c[2])).toEqual([10]);
    });

    test('the partial leg rejected: the trade carries on with its stop and the final target', async () => {
        const x = exchange();
        x.failPlace.add('ptgt');
        const tl = engine(x, ON);
        await filled(tl, x);
        expect(tl.activeBracket).toMatchObject({state: 'armed'});
        expect([leg(x, 'stop').amount, leg(x, 'target').amount]).toEqual([30, 20]);
        expect(x.closeOpenPosition).not.toHaveBeenCalled();
        expect(alert.mock.calls.some((c) => /Partial target leg rejected \(amount 10\)/.test(c[0]))).toBe(true);
    });

    test('the stop or the final target rejected: the bracket is flattened, the partial leg cancelled', async () => {
        for (const role of ['stop', 'target']) {
            const x = exchange();
            x.failPlace.add(role);
            const tl = engine(x, ON);
            await filled(tl, x);
            expect(x.closeOpenPosition).toHaveBeenCalledTimes(1);
            expect(cancelled(x)).toEqual(expect.arrayContaining(['stop', 'target', 'entry', 'ptgt']));
            expect(x.live.size).toBe(0);
        }
    });

    test('an entry filled in parts: the legs are resized, the partial leg with them', async () => {
        const x = exchange();
        const tl = engine(x, ON, 40);
        await tl.placeBracketOrder(UID, tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 9900, 10000,
            10300, {freshness: 3, strength: 2, time: 2, profitZone: 3}));
        at(x, 20);
        await tl.handleOrderUpdates([update('entry', 'open', 20, 40)]);
        expect([leg(x, 'stop').amount, leg(x, 'ptgt').amount, leg(x, 'target').amount]).toEqual([20, 10, 10]);
        at(x, 40);
        x.live.delete(UID + '|entry');
        await tl.handleOrderUpdates([update('entry', 'filled', 40, 40)]);
        expect([leg(x, 'stop').amount, leg(x, 'ptgt').amount, leg(x, 'target').amount]).toEqual([40, 20, 20]);
        // The resize cancelled the old partial leg with the old stop and target
        expect(cancelled(x)).toEqual(['stop', 'target', 'ptgt']);
    });

    test('labels stay within uidMaxLength with every role suffix, the partial leg\'s included', () => {
        const params = p(ON);
        const longest = 'u'.repeat(params.uidMaxLength - params.uidSuffixReserve);
        for (const role of ['entry', 'stop', 'target', 'ptgt', 'tstop']) {
            expect(('|' + role).length).toBeLessThanOrEqual(params.uidSuffixReserve);
            expect((longest + '|' + role).length).toBeLessThanOrEqual(params.uidMaxLength);
        }
    });
});

describe('after the partial fill', () => {
    let alert;
    beforeEach(() => {
        alert = jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => alert.mockRestore());

    test('the stop is cut to the position and moved to breakeven in one edit', async () => {
        const x = exchange();
        const tl = engine(x, ON);
        await filled(tl, x);
        await partialFills(tl, x);
        expect(x.editStopOrder.mock.calls).toEqual([[UID + '|stop', 20, 10000]]);
        expect(leg(x, 'stop')).toMatchObject({amount: 20, stop_price: 10000});
        expect(leg(x, 'target').amount).toBe(20);
        expect(tl.tradeManager._armedAmounts.get(UID)).toBe(20);
        expect(tl.activeBracket).toMatchObject({state: 'armed'});
        // A repeated update with no new fill changes nothing
        await tl.handleOrderUpdates([update('ptgt', 'filled', 10)]);
        expect(x.editStopOrder).toHaveBeenCalledTimes(1);
    });

    test('breakeven off: the stop keeps its price, only its size is cut', async () => {
        const x = exchange();
        const tl = engine(x, {partialTarget: Object.assign({}, PT, {breakeven: false})});
        await filled(tl, x);
        await partialFills(tl, x);
        expect(x.editStopOrder.mock.calls).toEqual([[UID + '|stop', 20, 9900]]);
    });

    test('the partial leg filled in part: the stop follows the position; breakeven only once it is complete',
        async () => {
            const x = exchange();
            const tl = engine(x, ON, 60);
            await filled(tl, x, 60);
            expect([leg(x, 'stop').amount, leg(x, 'ptgt').amount, leg(x, 'target').amount]).toEqual([60, 30, 30]);
            await partialFills(tl, x, 10, 50, 'open');
            expect(leg(x, 'stop')).toMatchObject({amount: 50, stop_price: 9900});
            await partialFills(tl, x, 30, 30, 'filled');
            expect(leg(x, 'stop')).toMatchObject({amount: 30, stop_price: 10000});
            expect(x.editStopOrder).toHaveBeenCalledTimes(2);
        });

    test('an entry remainder still resting is cancelled: nothing is added after a partial exit', async () => {
        const x = exchange();
        const tl = engine(x, ON, 40);
        await tl.placeBracketOrder(UID, tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 9900, 10000,
            10300, {freshness: 3, strength: 2, time: 2, profitZone: 3}));
        at(x, 20);
        await tl.handleOrderUpdates([update('entry', 'open', 20, 40)]);
        x.cancelByLabel.mockClear();
        await partialFills(tl, x, 10, 10);
        expect(cancelled(x)).toContain('entry');
        expect(x.live.has(UID + '|entry')).toBe(false);
        expect(leg(x, 'stop')).toMatchObject({amount: 10, stop_price: 10000});
        // A replayed entry update with no new fill changes nothing; a real new entry fill closes the position
        await tl.handleOrderUpdates([update('entry', 'open', 20, 40)]);
        expect(x.closeOpenPosition).not.toHaveBeenCalled();
        at(x, 30);
        await tl.handleOrderUpdates([update('entry', 'filled', 40, 40)]);
        expect(x.closeOpenPosition).toHaveBeenCalledTimes(1);
        expect(tl.activeBracket).toBeNull();
    });

    test('a position larger than the cut stop with no fill update (reconcile): closed at market', async () => {
        const x = exchange();
        const tl = engine(x, ON);
        await filled(tl, x);
        await partialFills(tl, x);
        at(x, 25);
        x.price = 10150;
        await tl.handleOpenOrders();
        expect(x.closeOpenPosition).toHaveBeenCalledTimes(1);
        expect(x.live.size).toBe(0);
    });

    test('the edit refused or thrown: the old stop stays; one retry on a poll 1 s later; refused again, the rest is' +
        ' closed at market (issue #252)', async () => {
        for (const mode of ['false', 'throw']) {
            const x = exchange();
            const tl = engine(x, ON);
            await filled(tl, x);
            x.editMode = mode;
            await partialFills(tl, x);
            // The update's own poll comes too soon for the retry: nothing is closed, the old stop rests
            expect(x.editStopOrder).toHaveBeenCalledTimes(1);
            expect(x.closeOpenPosition).not.toHaveBeenCalled();
            expect(leg(x, 'stop')).toMatchObject({amount: 30, stop_price: 9900});
            expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
            expect(alert.mock.calls.some((c) => /Could not cut the stop to the position 20 after the partial target:/
                .test(c[0]) && /tried once more/.test(c[0]))).toBe(true);
            tl.testClock.t += 999;
            await tl.handleOpenOrders();
            expect(x.editStopOrder).toHaveBeenCalledTimes(1);
            tl.testClock.t += 1;
            await tl.handleOpenOrders();
            expect(x.editStopOrder).toHaveBeenCalledTimes(2);
            expect(x.closeOpenPosition).toHaveBeenCalledTimes(1);
            expect(x.live.size).toBe(0);
            expect(tl.activeBracket).toBeNull();
            expect(tl.tradeManager._stopFitRetry.has(UID)).toBe(false);
        }
    });

    test('a refused cut whose retry is accepted keeps the trade, with the stop cut to the position', async () => {
        const x = exchange();
        const tl = engine(x, ON);
        await filled(tl, x);
        x.editMode = 'false';
        await partialFills(tl, x);
        x.editMode = 'ok';
        tl.testClock.t += 1000;
        await tl.handleOpenOrders();
        expect(x.editStopOrder.mock.calls).toEqual([[UID + '|stop', 20, 10000], [UID + '|stop', 20, 10000]]);
        expect(leg(x, 'stop')).toMatchObject({amount: 20, stop_price: 10000});
        expect(x.closeOpenPosition).not.toHaveBeenCalled();
        expect(tl.tradeManager._stopFitRetry.has(UID)).toBe(false);
    });

    test('a refused breakeven move with the size already cut is retried too, not left behind', async () => {
        const x = exchange();
        const tl = engine(x, ON);
        await filled(tl, x);
        // An update still 'open' cuts the stop to 20 at its old price (no breakeven before the leg is complete)
        await partialFills(tl, x, 10, 20, 'open');
        expect(leg(x, 'stop')).toMatchObject({amount: 20, stop_price: 9900});
        // The leg completes: only the price moves (breakeven), and that edit is refused. The stop is not larger than
        // the position, so only the retry mark brings the edit back
        x.editMode = 'false';
        await partialFills(tl, x, 10, 20);
        expect(x.editStopOrder.mock.calls.slice(-1)).toEqual([[UID + '|stop', 20, 10000]]);
        expect(x.closeOpenPosition).not.toHaveBeenCalled();
        x.editMode = 'ok';
        tl.testClock.t += 1000;
        await tl.handleOpenOrders();
        expect(leg(x, 'stop')).toMatchObject({amount: 20, stop_price: 10000});
        expect(x.closeOpenPosition).not.toHaveBeenCalled();
    });

    test('the retry mark is dropped when the bracket finishes', async () => {
        const x = exchange();
        const tl = engine(x, ON);
        await filled(tl, x);
        x.editMode = 'false';
        await partialFills(tl, x);
        expect(tl.tradeManager._stopFitRetry.has(UID)).toBe(true);
        // Another uid is not the active bracket: nothing is done for it
        expect(await tl.tradeManager.refitStopIfLarger('other', leg(x, 'stop'))).toBeNull();
        tl.markBracketFinished(UID);
        expect(tl.tradeManager._stopFitRetry.has(UID)).toBe(false);
    });

    test('an edit dropped silently: the next poll sees the stop still larger and closes the rest', async () => {
        const x = exchange();
        const tl = engine(x, ON);
        await filled(tl, x);
        x.editMode = 'silent';
        // The update's own poll already finds the stop larger than the position after the edit was sent
        await partialFills(tl, x);
        expect(x.editStopOrder).toHaveBeenCalledTimes(1);
        expect(x.closeOpenPosition).toHaveBeenCalledTimes(1);
        expect(alert.mock.calls.some((c) => /still larger than position 20 after an edit/.test(c[0]))).toBe(true);
    });

    test('no stop resting, or the position against the bracket: the rest is closed at market', async () => {
        for (const breakIt of [(x) => x.live.delete(UID + '|stop'), (x) => at(x, -20)]) {
            const x = exchange();
            const tl = engine(x, ON);
            await filled(tl, x);
            x.live.delete(UID + '|ptgt');
            breakIt(x);
            if (x.position.size === 0) {
                at(x, 20);
            }
            await tl.tradeManager.onPartialTargetFill(UID, 10, true);
            expect(x.closeOpenPosition).toHaveBeenCalledTimes(1);
        }
    });

    test('position or open orders unknown: nothing changes; a later poll cuts the stop', async () => {
        const x = exchange();
        const tl = engine(x, ON);
        await filled(tl, x);
        x.position = {size: null};
        x.live.delete(UID + '|ptgt');
        expect(await tl.tradeManager.onPartialTargetFill(UID, 10, true)).toBe(false);
        expect(x.editStopOrder).not.toHaveBeenCalled();
        at(x, 20);
        x.getOpenOrders.mockImplementationOnce(() => Promise.resolve(null));
        expect(await tl.tradeManager.fitStopToPosition(UID)).toBe(false);
        expect(x.editStopOrder).not.toHaveBeenCalled();
        // The poll: the stop (30) is larger than the position (20)
        x.price = 10100;
        await tl.handleOpenOrders();
        expect(x.editStopOrder.mock.calls).toEqual([[UID + '|stop', 20, 10000]]);
    });

    test('a stop that already fits the position is left alone (no edit)', async () => {
        const x = exchange();
        const tl = engine(x, {partialTarget: Object.assign({}, PT, {breakeven: false})});
        await filled(tl, x);
        await partialFills(tl, x);
        expect(x.editStopOrder).toHaveBeenCalledTimes(1);
        expect(await tl.tradeManager.fitStopToPosition(UID)).toBe(true);
        expect(x.editStopOrder).toHaveBeenCalledTimes(1);
    });

    test('the size step comes from the sizing spec, else contractMultiple (also when the spec throws)', () => {
        const x = exchange();
        const tl = engine(x, ON);
        expect(tl.tradeManager.sizeStep()).toBe(10);
        tl.getSizingSpec = () => ({sizeStep: 1});
        expect(tl.tradeManager.sizeStep()).toBe(1);
        tl.getSizingSpec = () => {
            throw new Error('no spec');
        };
        expect(tl.tradeManager.sizeStep()).toBe(10);
        expect(tl.partialLabel(UID)).toBe(UID + '|ptgt');
        expect(engine(exchange(), {}).partialLabel(UID)).toBe(false);
    });

    test('a partial fill for a bracket that is not the active one is ignored', async () => {
        const x = exchange();
        const tl = engine(x, ON);
        expect(await tl.tradeManager.onPartialTargetFill(UID, 10, true)).toBe(false);
        await tl.handleOrderUpdates([update('ptgt', 'cancelled', 0)]);
        expect(x.editStopOrder).not.toHaveBeenCalled();
    });
});

describe('one-cancels-other with the partial leg', () => {
    let alert;
    beforeEach(() => {
        alert = jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => alert.mockRestore());

    test('the stop fills before the partial: both target legs and the entry are cancelled', async () => {
        const x = exchange();
        const tl = engine(x, ON);
        await filled(tl, x);
        x.cancelByLabel.mockClear();
        at(x, 0);
        x.live.delete(UID + '|stop');
        await tl.handleOrderUpdates([update('stop', 'filled', 30)]);
        expect(cancelled(x)).toEqual(['stop', 'target', 'entry', 'ptgt']);
        expect(x.live.size).toBe(0);
        expect(tl.activeBracket).toBeNull();
        expect(x.closeOpenPosition).not.toHaveBeenCalled();
    });

    test('the stop fills after the partial: the final target is cancelled, the trade ends flat', async () => {
        const x = exchange();
        const tl = engine(x, ON);
        await filled(tl, x);
        await partialFills(tl, x);
        at(x, 0);
        x.live.delete(UID + '|stop');
        await tl.handleOrderUpdates([update('stop', 'filled', 20)]);
        expect(x.live.size).toBe(0);
        expect(tl.activeBracket).toBeNull();
        expect(x.closeOpenPosition).not.toHaveBeenCalled();
    });

    test('the final target fills after the partial: the stop is cancelled, nothing is closed', async () => {
        const x = exchange();
        const tl = engine(x, ON);
        await filled(tl, x);
        await partialFills(tl, x);
        at(x, 0);
        x.live.delete(UID + '|target');
        await tl.handleOrderUpdates([update('target', 'filled', 20)]);
        expect(x.live.size).toBe(0);
        expect(tl.activeBracket).toBeNull();
        expect(x.closeOpenPosition).not.toHaveBeenCalled();
    });

    test('the final target fills with the partial never filled: the rest is closed at market', async () => {
        const x = exchange();
        x.failPlace.add('ptgt');
        const tl = engine(x, ON);
        await filled(tl, x);
        at(x, 10);
        x.live.delete(UID + '|target');
        await tl.handleOrderUpdates([update('target', 'filled', 20)]);
        expect(x.closeOpenPosition).toHaveBeenCalledTimes(1);
        expect(x.live.size).toBe(0);
        expect(tl.activeBracket).toBeNull();
        expect(alert.mock.calls.some((c) => /Final target filled with position 10 left/.test(c[0]))).toBe(true);
    });

    test('the partial and the stop on the same bar: the partial update finds the position flat', async () => {
        // SimBroker delivers a bar's updates after the bar: the partial leg's fill arrives with the stop already
        // filled for the rest (or, in pessimistic mode, the stop fills first and the partial leg is cancelled)
        const x = exchange();
        const tl = engine(x, ON);
        await filled(tl, x);
        at(x, 0);
        x.live.delete(UID + '|ptgt');
        x.live.delete(UID + '|stop');
        x.cancelByLabel.mockClear();
        await tl.handleOrderUpdates([update('ptgt', 'filled', 10), update('stop', 'filled', 20)]);
        expect(x.editStopOrder).not.toHaveBeenCalled();
        expect(cancelled(x)).toEqual(['stop', 'target', 'entry', 'ptgt']);
        expect(x.live.size).toBe(0);
        expect(tl.activeBracket).toBeNull();
        expect(x.closeOpenPosition).not.toHaveBeenCalled();
    });

    test('a partial leg resting without a stop is a broken bracket and is cancelled', async () => {
        const x = exchange();
        const tl = engine(x, ON);
        x.live.set('other|ptgt', {label: 'other|ptgt', direction: 'sell', amount: 10, order_id: 'other|ptgt',
            price: 10100});
        await tl.removeBrokenBracketOrders(await tl.getOpenOrdersAsBracketOrdersMap());
        expect(x.cancelByLabel.mock.calls.map((c) => c[0])).toEqual(['other|ptgt']);
    });

    test('with the time stop: the close is for what is left, and the partial label is cancelled too', async () => {
        const x = exchange();
        const tl = engine(x, Object.assign({timeStopBars: 1}, ON));
        await filled(tl, x);
        await partialFills(tl, x);
        tl.closedBars = [{time: T + MIN, open: 10100, high: 10110, low: 10090, close: 10100}];
        x.onMarket = () => at(x, 0);
        await tl.handleOpenOrders();
        expect(placed(x, 'tstop').map((c) => [c[1], c[2], c[5]])).toEqual([['sell_market', 20, true]]);
        expect(x.live.size).toBe(0);
        expect(tl.activeBracket).toBeNull();
    });
});

describe('restart with an open position and resting legs', () => {
    let alert;
    beforeEach(() => {
        alert = jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => alert.mockRestore());

    test('the partial filled before the restart, the stop not yet cut: the first poll cuts it (size only)',
        async () => {
            const x = exchange();
            const before = engine(x, ON);
            await filled(before, x);
            // The process stops right after the partial leg filled
            x.live.delete(UID + '|ptgt');
            at(x, 20);
            const tl = engine(x, ON);
            x.price = 10100;
            await tl.handleOpenOrders();
            expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
            await tl.handleOpenOrders();
            expect(x.editStopOrder.mock.calls).toEqual([[UID + '|stop', 20, 9900]]);
            expect(x.closeOpenPosition).not.toHaveBeenCalled();
        });

    test('the partial leg still resting: adopted, and its later fill cuts the stop', async () => {
        const x = exchange();
        await filled(engine(x, ON), x);
        const tl = engine(x, ON);
        await tl.handleOpenOrders();
        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
        await partialFills(tl, x);
        expect(leg(x, 'stop')).toMatchObject({amount: 20, stop_price: 10000});
    });
});

describe('off (partialTarget missing or null): the order calls are those of master', () => {
    test('no partial leg, no extra cancel label, no extra edit', async () => {
        const calls = [];
        for (const params of [{}, {partialTarget: null}]) {
            const x = exchange();
            const tl = engine(x, params);
            await filled(tl, x);
            at(x, 0);
            x.live.delete(UID + '|stop');
            await tl.handleOrderUpdates([update('stop', 'filled', 30)]);
            expect(placed(x, 'ptgt')).toEqual([]);
            expect(cancelled(x)).toEqual(['stop', 'target', 'entry']);
            calls.push([x.placeOrder.mock.calls, x.cancelByLabel.mock.calls, x.editStopOrder.mock.calls]);
        }
        expect(calls[1]).toEqual(calls[0]);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// The trade log: one trade, two exit fills
// ---------------------------------------------------------------------------------------------------------------

describe('trade log with a partial exit', () => {
    const LINEAR = {name: 'X', inverse: false, settlementCurrency: 'USDC'};
    const TUID = 'S:90|E:100|T:130|1700000000|1700000100';
    const row = (time, label, direction, price, amount, position, orderId, fee, pnl) => ({type: 'fill',
        time: time, label: label, order_id: orderId, direction: direction, price: price, amount: amount,
        liquidity: 'maker', fee: fee, realized_pnl: pnl, instrument: 'X', currency: 'USDC', position: position,
        equity: 0});
    const requests = (edit) => [{time: T, method: 'placeOrder', args: ['X', 'buy_limit', 3, 100, `${TUID}|entry`,
        false]}].concat(edit === undefined ? [] : [{time: T + 3 * MIN, method: 'editStopOrder',
        args: ['SIM-2', 2, edit]}]);
    const entry = row(T + MIN, `${TUID}|entry`, 'buy', 100, 3, 3, 'SIM-1', 0.03, 0);
    const partial = row(T + 2 * MIN, `${TUID}|ptgt`, 'sell', 110, 1, 2, 'SIM-3', 0.011, 10);
    const log = (exit, edit) => buildTradeLog({ledger: [entry, partial, exit], requests: requests(edit),
        spec: LINEAR, bars: {time: [T + MIN, T + 2 * MIN, T + 3 * MIN, T + 4 * MIN], high: [101, 111, 108, 101],
            low: [99, 105, 100, 99]}}).trades;

    test('one trade; R is the size-weighted result over the planned risk of the whole entry', () => {
        // The stop moved to breakeven (100) fills for the rest: realised 1 x 10 + 2 x 0 = 10, fees 0.03 + 0.011 + 0.02
        const trades = log(row(T + 4 * MIN, `${TUID}|stop`, 'sell', 100, 2, 0, 'SIM-2', 0.02, 0), 100);
        expect(trades.length).toBe(1);
        const t = trades[0];
        expect(t.entry_amount).toBe(3);
        expect(t.risk_ccy).toBe(30);
        expect(t.gross_pnl_ccy).toBe(10);
        expect(t.fees_ccy).toBeCloseTo(0.061, 12);
        expect(t.r_multiple).toBeCloseTo((10 - 0.061) / 30, 12);
        expect(t.fees_r).toBeCloseTo(0.061 / 30, 12);
        // Exit price: the average of the two exit fills by amount; exit time and holding time: the last exit
        expect(t.exit_price).toBeCloseTo((110 + 2 * 100) / 3, 12);
        expect(t.exit_time).toBe(new Date(T + 4 * MIN).toISOString());
        expect(t.holding_minutes).toBe(3);
        // Excursions in price-R over the whole holding time: MFE from the bars strictly between entry and last exit
        expect(t.mfe_r).toBeCloseTo((111 - 100) / 10, 12);
        expect(t.mae_r).toBeCloseTo((99 - 100) / 10, 12);
        expect(t.exit_reason).toBe('breakeven_stop');
    });

    test('a stop edit that only cut the size is not a move: the exit reads stop', () => {
        expect(log(row(T + 4 * MIN, `${TUID}|stop`, 'sell', 90, 2, 0, 'SIM-2', 0.02, -20), 90)[0].exit_reason)
            .toBe('stop');
        expect(log(row(T + 4 * MIN, `${TUID}|stop`, 'sell', 95, 2, 0, 'SIM-2', 0.02, -10), 95)[0].exit_reason)
            .toBe('trail_stop');
    });

    test('the other exits keep their names; the partial leg as the last exit is partial_target', () => {
        expect(log(row(T + 4 * MIN, `${TUID}|target`, 'sell', 130, 2, 0, 'SIM-4', 0.02, 60))[0].exit_reason)
            .toBe('target');
        expect(log(row(T + 4 * MIN, `${TUID}|tstop`, 'sell', 104, 2, 0, 'SIM-5', 0.02, 8))[0].exit_reason)
            .toBe('time_stop');
        const last = buildTradeLog({ledger: [entry, row(T + 2 * MIN, `${TUID}|target`, 'sell', 130, 2, 1, 'SIM-4',
            0.02, 60), row(T + 2 * MIN, `${TUID}|ptgt`, 'sell', 110, 1, 0, 'SIM-3', 0.011, 10)],
        requests: requests(), spec: LINEAR}).trades;
        expect(last.map((t) => t.exit_reason)).toEqual(['partial_target']);
        expect(last[0].r_multiple).toBeCloseTo((70 - 0.061) / 30, 12);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Both engine paths decide the same trades with the setting on and off
// ---------------------------------------------------------------------------------------------------------------

describe('StrategyEngine and TradingLogic agree with the partial target on and off', () => {
    beforeEach(useFixedClock);
    afterEach(() => jest.useRealTimers());

    function both(params) {
        const all = Object.assign({exitPlan: 'plan2'}, params);
        const {tl, connector} = makeLogic({bars: {[H_LTF]: f.TRADE}, price: f.TRADE_PRICE, logic: {params: all}});
        tl.assessTimeFrame(H_LTF);
        const se = new StrategyEngine(all);
        const result = {zones: {LTF: tl.zoneMap.get(H_LTF)}, freshnessStates: {LTF: new Map()}, htfReward: 3,
            htfRisk: 1, curve: 'EQUAL', trend: 'UP'};
        const snapshot = {timeframes: {LTF: H_LTF}, prices: {LTF: f.TRADE_PRICE}, now: f.NOW,
            orderTypes: connector.getOrderTypes()};
        const barMaps = {LTF: tl.barMap.get(H_LTF)};
        const zone = tl.getLatestDemandTimeFrame(H_LTF);
        const prices = (bo) => [bo.direction, bo.entry.orderType, bo.entry.price, bo.stop.price, bo.target.price];
        return {
            logic: prices(tl.getTradeOrder(zone, H_LTF).bracketOrder),
            engine: prices(se.tradeOrder(zone, 'LTF', result, barMaps, snapshot, se.params).bracketOrder),
            intents: se.decideTrades(result, barMaps, snapshot, se.params).map((i) => [i.accepted, i.reason || null,
                i.bracketOrder ? prices(i.bracketOrder) : null])
        };
    }

    test('the same bracket from both, and the same as with the setting off', () => {
        const off = both({});
        const on = both(ON);
        expect(on.engine).toEqual(on.logic);
        expect(on).toEqual(off);
        expect(on.intents.some((i) => i[0])).toBe(true);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Synthetic replay through the real connector and SimBroker
// ---------------------------------------------------------------------------------------------------------------

describe('synthetic backtest replay (the runner scenario)', () => {
    let errorSpy;
    beforeEach(() => {
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => jest.restoreAllMocks());

    /** The scenario up to its entry fill (price dips to 100.5), then `tail` instead of the rally to the target. */
    function storeWith(tail) {
        const s = scenario();
        const head = s.bars.filter((b) => b.time < s.replayFrom + 4 * MIN);
        const last = head[head.length - 1];
        const path = new PathBuilder(last.time + MIN, last.close);
        tail(path);
        return {replayFrom: s.replayFrom, store: toStore([warmupSentinel(s.replayFrom)].concat(head, path.bars))};
    }

    async function replay(params, tail) {
        const {store, replayFrom} = tail ? storeWith(tail) : scenarioStore();
        const c = new HistoricalDataConnector({instrument: BT_INSTRUMENT,
            timeframes: [TIMEFRAMES.HTF, TIMEFRAMES.ITF, TIMEFRAMES.LTF], replayFrom, store});
        const result = await runBacktest({connector: c, timeframes: TIMEFRAMES,
            params: Object.assign({contextRules: 'legacy'}, NO_BUFFER, params)});
        expect(c.fatalError).toBeNull();
        return result;
    }

    const places = (result, role) => result.requests.filter((r) => r.method === 'placeOrder' &&
        new RegExp(`\\|${role}$`).test(r.args[4]));
    const exitFills = (result) => result.ledger.filter((e) => e.type === 'fill' && !/\|entry$/.test(e.label));
    const trades = (result) => buildTradeLog({ledger: result.ledger, requests: result.requests,
        spec: {inverse: true, settlementCurrency: 'BTC'}}).trades;

    test('the rally to the target: the partial fills first at +1R, then the final target for the rest', async () => {
        const result = await replay(ON);
        const [stop] = places(result, 'stop');
        const [partial] = places(result, 'ptgt');
        const [target] = places(result, 'target');
        // Entry 101, stop 99.5: +1R is 102.5; size 30 split 10 and 20; all three reduce_only
        expect([partial.args[1], partial.args[2], partial.args[3], partial.args[5]])
            .toEqual(['sell_limit', 10, 102.5, true]);
        expect([target.args[2], target.args[5], stop.args[2], stop.args[5]]).toEqual([20, true, 30, true]);
        // The scenario's last bar reaches both: the partial leg, sent first, fills first. The position is flat when
        // its update arrives, so no stop edit is sent; the trade is named by its last exit
        expect(exitFills(result).map((e) => [e.label.split('|').pop(), e.amount, e.position]))
            .toEqual([['ptgt', 10, 20], ['target', 20, 0]]);
        expect(result.requests.filter((r) => r.method === 'editStopOrder')).toEqual([]);
        const t = trades(result);
        expect(t.map((x) => x.exit_reason)).toEqual(['target']);
        expect(t[0].entry_amount).toBe(30);
        expect(errorSpy.mock.calls.filter((call) => /POSITION UNPROTECTED/.test(call[0] + ''))).toEqual([]);
        expect(result.requests.filter((r) => r.method === 'closeOpenPosition')).toEqual([]);
    });

    test('up through +1R and back: the rest leaves on the breakeven stop; R between 0 and the partial', async () => {
        // 103.5 trades through the partial at 102.5 but not Plan #1's 2R breakeven level (104); then down through
        // the entry (101) and the planned stop (99.5)
        const back = (path) => path.ramp(103.5, 3).ramp(100, 4).base(3, 99.5, 100.5);
        const result = await replay(ON, back);
        expect(exitFills(result).map((e) => [e.label.split('|').pop(), e.amount]))
            .toEqual([['ptgt', 10], ['stop', 20]]);
        // The stop was cut to the 20 left and moved to breakeven (101) in one edit when the partial filled
        expect(result.requests.filter((r) => r.method === 'editStopOrder').map((r) => [r.args[1], r.args[2]]))
            .toEqual([[20, 101]]);
        const t = trades(result);
        expect(t.map((x) => x.exit_reason)).toEqual(['breakeven_stop']);
        const off = trades(await replay({}, back));
        // Without the partial, Plan #1 has no breakeven before 2R: the same path stops out at the planned stop
        expect(off.map((x) => x.exit_reason)).toEqual(['stop']);
        expect(t[0].r_multiple).toBeGreaterThan(off[0].r_multiple);
        expect(t[0].r_multiple).toBeLessThan(1 / 3);
        expect(errorSpy.mock.calls.filter((call) => /POSITION UNPROTECTED/.test(call[0] + ''))).toEqual([]);
    });

    test('straight down after the fill: the stop fills for the whole position; both target legs are cancelled',
        async () => {
            const down = (path) => path.ramp(98, 4);
            const result = await replay(ON, down);
            expect(exitFills(result).map((e) => [e.label.split('|').pop(), e.amount])).toEqual([['stop', 30]]);
            const uid = places(result, 'stop')[0].args[4].replace(/\|stop$/, '');
            for (const role of ['target', 'ptgt']) {
                expect(result.requests.some((r) => r.method === 'cancelByLabel' && r.args[0] === `${uid}|${role}`))
                    .toBe(true);
            }
            expect(trades(result).map((x) => x.exit_reason)).toEqual(['stop']);
        });

    test('off: the replay is byte-identical with the key missing and null', async () => {
        const a = await replay({});
        const b = await replay({partialTarget: null});
        expect(b.ledgerHash).toBe(a.ledgerHash);
        expect(hashJson(b.requests)).toBe(hashJson(a.requests));
        expect(hashJson(b.decisions)).toBe(hashJson(a.decisions));
        expect(places(a, 'ptgt')).toEqual([]);
    });
});
