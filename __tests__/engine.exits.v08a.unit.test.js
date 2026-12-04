/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// V08a (issue #103): the structure trail (`trailMode: 'structure'`) and the time stop (`timeStopBars`), both off by
// default (docs/exit-engineering.md). The pure rules in src/engine/exits.js, then the order side in the
// TradeManager: a stop only ever moves toward profit and never from a bar that has not closed, and a time stop only
// ever closes the position with a reduce_only market order, leaving nothing behind to fill. Edge cases: a stop or
// target that fills around the time stop, a rejected or partly filled close, and a restart.

const exits = require('../src/engine/exits');
const {createParams, DEFAULT_PARAMS} = require('../src/engine/params');
const TradingLogic = require('../src/tradinglogic');
const StrategyEngine = require('../src/engine/strategyengine');
const {runBacktest} = require('../src/backtest/runner');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {buildTradeLog} = require('../src/backtest/tradelog');
const {normaliseConfig, engineParams, resolveCosts} = require('../scripts/backtest/run');
const {hashJson} = require('../src/backtest/runner');
const {scenario, scenarioStore, warmupSentinel, toStore, PathBuilder, TIMEFRAMES, INSTRUMENT: BT_INSTRUMENT} =
    require('./fixtures/backtest-scenario');
const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, HTF: H_HTF, ITF: H_ITF, LTF: H_LTF} = require('./fixtures/harness');

const p = (overrides) => createParams(overrides);
const MIN = 60000;
const NO_BUFFER = {stopBufferTicks: 0, stopBufferAtr: 0};

// ---------------------------------------------------------------------------------------------------------------
// Parameters and the run config: off by default, and off means exactly what master had
// ---------------------------------------------------------------------------------------------------------------

describe('parameters', () => {
    test('off by default: trail off, and no timeStopBars key in the defaults (missing means 0)', () => {
        expect(DEFAULT_PARAMS.trailMode).toBe('off');
        expect(Object.prototype.hasOwnProperty.call(DEFAULT_PARAMS, 'timeStopBars')).toBe(false);
        expect(exits.timeStopBars(p())).toBe(0);
        expect(exits.timeStopBars(p({timeStopBars: 96}))).toBe(96);
        expect(exits.TRAIL_MODES).toEqual(['off', 'technical', 'structure']);
    });

    test.each([
        [{timeStopBars: -1}, /timeStopBars must be/],
        [{timeStopBars: 1.5}, /timeStopBars must be/],
        [{timeStopBars: '96'}, /timeStopBars must be/],
        [{timeStopBars: NaN}, /timeStopBars must be/],
        [{timeStopBars: null}, /timeStopBars must be/],
        [{exitRules: 'legacy', trailMode: 'structure'}, /need exitRules 'spec'/],
        [{exitRules: 'legacy', timeStopBars: 4}, /need exitRules 'spec'/]
    ])('%j is refused', (overrides, message) => {
        expect(() => exits.assertExitRules(p(overrides), true)).toThrow(message);
    });

    test('accepted: structure trail, time stop, both, live too; legacy with the time stop at 0', () => {
        for (const o of [{trailMode: 'structure'}, {timeStopBars: 0}, {timeStopBars: 96},
            {trailMode: 'structure', timeStopBars: 96}]) {
            expect(() => exits.assertExitRules(p(o), false)).not.toThrow();
            expect(() => new StrategyEngine(o)).not.toThrow();
        }
        expect(() => exits.assertExitRules(p({exitRules: 'legacy', timeStopBars: 0}), true)).not.toThrow();
        expect(() => new StrategyEngine({exitRules: 'legacy', trailMode: 'structure'}, {backtest: true}))
            .toThrow(/need exitRules 'spec'/);
    });
});

describe('run config (default-off rule)', () => {
    const base = {data: {manifest: 'm.json'}, from: '2024-01-01', to: '2024-02-01'};
    // Recorded on master at 3180696 with this config, without V08a: the same formula as trialInput's paramHash
    const MASTER_CONFIG_HASH = '4474fec3ea9d9d74aa456a3942e32994e1c4ed79e80551551ce5ebcc2be1abe2';
    const MASTER_PARAM_HASH = '383fcc92c8b9249c431c5d34061684007be0275a532dfa6bb05cf633c5cb2558';
    const paramHash = (c) => hashJson({instrument: c.instrument, venue: c.venue, timeframes: c.timeframes,
        params: createParams(engineParams(c)), costs: resolveCosts(c)});

    test('a config without the new keys, or with timeStopBars 0, hashes as on master', () => {
        for (const raw of [base, Object.assign({timeStopBars: 0}, base), Object.assign({trailMode: 'off'}, base)]) {
            const c = normaliseConfig(raw);
            expect(c).not.toHaveProperty('timeStopBars');
            expect(engineParams(c)).not.toHaveProperty('timeStopBars');
            expect(hashJson(c)).toBe(MASTER_CONFIG_HASH);
            expect(paramHash(c)).toBe(MASTER_PARAM_HASH);
        }
    });

    test('the variants are written into the config and the engine parameters, and change both hashes', () => {
        const c = normaliseConfig(Object.assign({trailMode: 'structure', timeStopBars: 96}, base));
        expect(c).toMatchObject({trailMode: 'structure', timeStopBars: 96});
        expect(engineParams(c)).toMatchObject({trailMode: 'structure', timeStopBars: 96});
        expect(hashJson(c)).not.toBe(MASTER_CONFIG_HASH);
        expect(paramHash(c)).not.toBe(MASTER_PARAM_HASH);
    });

    test.each([
        [{timeStopBars: -2}, /Config timeStopBars must be/],
        [{timeStopBars: 2.5}, /Config timeStopBars must be/],
        [{trailMode: 'swing'}, /Config trailMode must be/],
        [{exitRules: 'legacy', timeStopBars: 3}, /need exitRules 'spec'/],
        [{strategy: 'tsmom', timeStopBars: 3}, /applies to the zones strategy only/]
    ])('%j is refused', (extra, message) => {
        expect(() => normaliseConfig(Object.assign({}, base, extra))).toThrow(message);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Pure rules
// ---------------------------------------------------------------------------------------------------------------

const T = 1700000100000;
/** Closed 1-minute bars from T, one per low (buy side); highs are lows + 30. */
const barsFromLows = (lows, start = T) => lows.map((low, i) => ({time: start + i * MIN, open: low + 10,
    high: low + 30, low: low, close: low + 20}));
/** The same from highs (sell side); lows are highs - 30. */
const barsFromHighs = (highs, start = T) => highs.map((high, i) => ({time: start + i * MIN, open: high - 10,
    high: high, low: high - 30, close: high - 20}));

describe('structure trail stop (pure)', () => {
    const P = p(NO_BUFFER);
    const LOWS = [10010, 10020, 10005, 10030, 10050, 10085, 10080, 10060, 10090, 10100];

    test('the newest swing low confirmed by pivotLen (2) closed bars after it', () => {
        const at = (k) => exits.structureTrailStop({direction: 'buy', sinceTime: T, bars: barsFromLows(LOWS)
            .slice(0, k)}, P, 0.5, 0);
        // Bar 2 (10005) is a pivot once bars 3 and 4 have closed; bar 7 (10060) once bars 8 and 9 have
        expect([4, 5, 9, 10].map(at)).toEqual([null, 10005, 10005, 10060]);
    });

    test('pivots that opened before the fill do not count', () => {
        const bars = barsFromLows(LOWS);
        expect(exits.structureTrailStop({direction: 'buy', sinceTime: T + 3 * MIN, bars: bars.slice(0, 5)}, P,
            0.5, 0)).toBeNull();
        expect(exits.structureTrailStop({direction: 'buy', sinceTime: T + 3 * MIN, bars: bars}, P, 0.5, 0))
            .toBe(10060);
        // No bar after the fill at all
        expect(exits.structureTrailStop({direction: 'buy', sinceTime: T + 99 * MIN, bars: bars}, P, 0.5, 0))
            .toBeNull();
        expect(exits.structureTrailStop({direction: 'buy', sinceTime: T, bars: undefined}, P, 0.5, 0)).toBeNull();
    });

    test('the stop buffer and the tick: buy rounds down, sell rounds up', () => {
        const buffered = p({stopBufferTicks: 3, stopBufferAtr: 0});
        expect(exits.structureTrailStop({direction: 'buy', sinceTime: T, bars: barsFromLows(LOWS)}, buffered, 0.5,
            0)).toBe(10058.5);
        const HIGHS = [10090, 10080, 10095, 10070, 10050, 10015, 10020, 10040, 10010, 10000];
        expect(exits.structureTrailStop({direction: 'sell', sinceTime: T, bars: barsFromHighs(HIGHS)}, P, 0.5, 0))
            .toBe(10040);
        expect(exits.structureTrailStop({direction: 'sell', sinceTime: T, bars: barsFromHighs(HIGHS)}, buffered,
            0.5, 0)).toBe(10041.5);
        // ATR buffer: max(3 ticks, 0.1 x ATR 40) = 4
        expect(exits.structureTrailStop({direction: 'buy', sinceTime: T, bars: barsFromLows(LOWS)},
            p({stopBufferTicks: 3, stopBufferAtr: 0.1}), 0.5, 40)).toBe(10056);
    });

    test('pivot length from pivotLen (spec image7), at least 1', () => {
        // With pivotLen 1, bar 2 (10005) is confirmed by bar 3 alone
        expect(exits.structureTrailStop({direction: 'buy', sinceTime: T, bars: barsFromLows(LOWS).slice(0, 4)},
            p(Object.assign({pivotLen: 1}, NO_BUFFER)), 0.5, 0)).toBe(10005);
        expect(exits.structureTrailStop({direction: 'buy', sinceTime: T, bars: barsFromLows(LOWS).slice(0, 4)},
            p(Object.assign({pivotLen: 0}, NO_BUFFER)), 0.5, 0)).toBe(10005);
    });

    test('no lookahead: changing later bars never changes an earlier answer', () => {
        const a = barsFromLows(LOWS);
        const b = barsFromLows(LOWS.slice(0, 6).concat([9000, 12000, 9500, 9400]));
        for (let k = 0; k <= 6; k++) {
            expect(exits.structureTrailStop({direction: 'buy', sinceTime: T, bars: b.slice(0, k)}, P, 0.5, 0))
                .toBe(exits.structureTrailStop({direction: 'buy', sinceTime: T, bars: a.slice(0, k)}, P, 0.5, 0));
        }
    });
});

describe('time stop (pure)', () => {
    const bars = barsFromLows([1, 2, 3, 4, 5], T - 2 * MIN);   // opened at T-2, T-1, T, T+1, T+2 minutes

    test('due once n closed bars opened at or after the fill', () => {
        expect(exits.timeStopDue(T, bars.slice(0, 4), 3)).toBe(false);
        expect(exits.timeStopDue(T, bars, 3)).toBe(true);
        expect(exits.timeStopDue(T + 1, bars, 3)).toBe(false);
    });

    test('off at 0, and never due without a fill time or bars', () => {
        expect(exits.timeStopDue(T, bars, 0)).toBe(false);
        expect(exits.timeStopDue(undefined, bars, 1)).toBe(false);
        expect(exits.timeStopDue(T, undefined, 1)).toBe(false);
    });
});

describe('with the breakeven move: the more protective stop wins (exits.nextStop)', () => {
    const t = (trailStop) => ({direction: 'buy', entry: 10000, initialStop: 9900, currentStop: 9900, price: 10210,
        best: 10210, trailStop: trailStop, trailReason: 'structure trail'});

    test('a structure stop above the entry beats breakeven; one below loses to it', () => {
        expect(exits.nextStop(t(10050), p(), 0.5)).toEqual({stop: 10050, reason: 'structure trail'});
        expect(exits.nextStop(t(9950), p(), 0.5)).toEqual({stop: 10000, reason: 'breakeven'});
    });

    test('never to or past price, never within minStopDistanceTicks of it, never loosened', () => {
        expect(exits.nextStop(t(10210), p({exitPlan: 'zone_target'}), 0.5)).toBeNull();
        expect(exits.nextStop(t(10209.5), p({exitPlan: 'zone_target'}), 0.5)).toBeNull();
        expect(exits.nextStop(Object.assign(t(9950), {currentStop: 10000}), p({exitPlan: 'zone_target'}), 0.5))
            .toBeNull();
    });
});

// ---------------------------------------------------------------------------------------------------------------
// The order side (the same exchange fake as engine.exits.unit.test.js)
// ---------------------------------------------------------------------------------------------------------------

const ORDER_TYPES = {
    buylimit: 'buy_limit', buystopmarket: 'buy_stop_market', selllimit: 'sell_limit',
    sellstopmarket: 'sell_stop_market', buymarket: 'buy_market', sellmarket: 'sell_market'
};
const INSTRUMENT = 'BTC-TEST';
const LTF = '1';
const UID = 'S:9900|E:10000|T:10300|1700000000|1700000100';

/** An exchange fake: resting orders by label (stops keep a stop_price), a position, a settable price. Market
 * orders do not rest; `onMarket` decides what a market order does to the position (default: nothing yet). */
function exchange() {
    const x = {
        price: 10000,
        position: {size: 0, leverage: 1, floating_profit_loss: 0},
        live: new Map(),
        failEdit: false,
        failCancel: new Set(),
        failPlace: new Set(),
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
            if (x.failEdit) {
                return Promise.reject(new Error('edit rejected'));
            }
            const o = x.live.get(orderId);
            if (o) {
                o.stop_price = stopPrice;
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

/** An engine on the fake, with a settable clock and a settable list of closed LTF bars. */
function engine(x, params, clock = {t: T}) {
    // The settable clock is simulated time, so it is also the monotonic clock of the clock-jump check (#168)
    const fake = {now: () => clock.t};
    const tl = new TradingLogic(x, false, {params, clock: fake, monotonicClock: fake});
    tl.LTF = LTF;
    tl.insturmentTimeframeMap = new Map([[LTF, INSTRUMENT]]);
    tl.bracketReleaseGraceMs = 0;
    tl.closedBars = [];
    tl.getClosedBars = () => tl.closedBars;
    jest.spyOn(tl, 'getBracketTradeSize').mockReturnValue({size: 30, reason: null});
    return tl;
}

function buyBracket(tl) {
    return tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 9900, 10000, 10300,
        {freshness: 3, strength: 2, time: 2, profitZone: 3});
}

const stopOf = (x) => (x.live.get(UID + '|stop') || {}).stop_price;
const fill = (amount, state = 'filled') =>
    ({label: UID + '|entry', order_state: state, filled_amount: amount, amount: 30, direction: 'buy'});
const placed = (x, role) => x.placeOrder.mock.calls.filter((c) => c[4] === UID + '|' + role);

/** Fill the entry fully (the exchange removes it), with the position open. */
async function filled(tl, x, amount = 30) {
    await tl.placeBracketOrder(UID, buyBracket(tl));
    x.position = {size: amount, leverage: 1, floating_profit_loss: 0};
    x.live.delete(UID + '|entry');
    await tl.handleOrderUpdates([fill(amount)]);
}

async function poll(tl, x, price) {
    x.price = price;
    await tl.handleOpenOrders();
}

describe('structure trail on the order flow', () => {
    const LOWS = [10010, 10020, 10005, 10030, 10050, 10085, 10080, 10060, 10090, 10100];
    const PRICES = [10040, 10050, 10040, 10060, 10080, 10110, 10100, 10090, 10120, 10130, 10125];

    /** Reveal one more closed bar per poll and return the resting stop after each. */
    async function walk(params, lows, prices = PRICES) {
        const x = exchange();
        const clock = {t: T};
        const tl = engine(x, Object.assign({trailMode: 'structure', exitPlan: 'zone_target'}, NO_BUFFER, params),
            clock);
        await filled(tl, x);
        const bars = barsFromLows(lows);
        const stops = [];
        for (let k = 0; k <= bars.length; k++) {
            clock.t = T + k * MIN;
            tl.closedBars = bars.slice(0, k);
            await poll(tl, x, prices[k]);
            stops.push(stopOf(x));
            expect(x.position.size === 0 || x.live.has(UID + '|stop')).toBe(true);
        }
        return {x, tl, stops};
    }

    test('the stop steps up behind each confirmed swing low, only toward profit', async () => {
        const {x, stops} = await walk({}, LOWS);
        expect(stops).toEqual([9900, 9900, 9900, 9900, 9900, 10005, 10005, 10005, 10005, 10005, 10060]);
        expect(x.editStopOrder).toHaveBeenCalledTimes(2);
        expect(x.closeOpenPosition).not.toHaveBeenCalled();
    });

    test('no lookahead: different later bars leave every earlier stop move unchanged', async () => {
        const first = await walk({}, LOWS);
        const changed = LOWS.slice(0, 6).concat([10200, 9000, 10300, 10400]);
        const second = await walk({}, changed);
        expect(second.stops.slice(0, 7)).toEqual(first.stops.slice(0, 7));
        expect(second.stops).not.toEqual(first.stops);
    });

    test('a lower swing low later never loosens the stop', async () => {
        const lows = LOWS.concat([10070, 10040, 10065, 10080]);
        const prices = PRICES.concat([10090, 10070, 10090, 10100]);
        const {stops} = await walk({}, lows, prices);
        expect(stops[stops.length - 1]).toBe(10060);
        expect(Math.min(...stops.slice(10))).toBe(10060);
    });

    test('with Plan #1: breakeven at 2R and the structure stop together, the higher one rests', async () => {
        const x = exchange();
        const clock = {t: T};
        const tl = engine(x, Object.assign({trailMode: 'structure'}, NO_BUFFER), clock);
        await filled(tl, x);
        // A swing low at 9950, below the entry: breakeven (10000) is higher once price reached +2R
        tl.closedBars = barsFromLows([9980, 9970, 9950, 9990, 10010]);
        await poll(tl, x, 10100);
        expect(stopOf(x)).toBe(9950);
        await poll(tl, x, 10200);
        expect(stopOf(x)).toBe(10000);
    });

    test('a failed edit leaves the old stop; a bracket with an entry still resting is not moved', async () => {
        const x = exchange();
        const tl = engine(x, Object.assign({trailMode: 'structure', exitPlan: 'zone_target'}, NO_BUFFER));
        await tl.placeBracketOrder(UID, buyBracket(tl));
        x.position = {size: 10, leverage: 1, floating_profit_loss: 0};
        await tl.handleOrderUpdates([fill(10, 'open')]);
        tl.closedBars = barsFromLows(LOWS);
        await poll(tl, x, 10050);
        expect(stopOf(x)).toBe(9900);
        x.live.delete(UID + '|entry');
        x.failEdit = true;
        await poll(tl, x, 10120);
        expect(stopOf(x)).toBe(9900);
        expect(tl.activeBracket).toMatchObject({state: 'armed'});
        x.failEdit = false;
        await poll(tl, x, 10120);
        expect(stopOf(x)).toBe(10060);
    });

    test('a host without closed bars, or a bracket without a fill time, gives no structure stop', () => {
        const x = exchange();
        const tl = engine(x, {trailMode: 'structure'});
        expect(tl.tradeManager.structureTrailStop('buy', undefined, 0.5)).toBeNull();
        tl.tradeManager.host = Object.assign(Object.create(tl), {getClosedBars: undefined});
        expect(tl.tradeManager.structureTrailStop('buy', T, 0.5)).toBeNull();
    });
});

describe('time stop on the order flow', () => {
    /** An engine with timeStopBars 3, filled at T, and closed 1-minute bars from T - 1 minute to `upTo`. */
    async function setup(params = {}) {
        const x = exchange();
        const clock = {t: T};
        const tl = engine(x, Object.assign({timeStopBars: 3}, params), clock);
        await filled(tl, x);
        const reveal = (count) => {
            // `count` bars that opened at or after T have closed; one bar before the fill is always there
            clock.t = T + count * MIN + MIN;
            tl.closedBars = barsFromLows(new Array(count + 1).fill(10050), T - MIN);
        };
        return {x, tl, clock, reveal};
    }

    test('not due before 3 closed bars after the fill; then a reduce_only market close for the position', async () => {
        const {x, tl, reveal} = await setup();
        for (const count of [0, 1, 2]) {
            reveal(count);
            await poll(tl, x, 10200);
            expect(placed(x, 'tstop')).toEqual([]);
        }
        // At +2R the breakeven move was made on the earlier polls
        expect(stopOf(x)).toBe(10000);
        reveal(3);
        await poll(tl, x, 10210);
        expect(placed(x, 'tstop').map((c) => [c[1], c[2], c[5]])).toEqual([['sell_market', 30, true]]);
        expect(x.editStopOrder).toHaveBeenCalledTimes(1);
        // The close fills at the next bar (a replay): until then the reduce_only legs keep protecting
        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'closing'});
        expect(x.live.has(UID + '|stop')).toBe(true);
        expect(tl.canOpenNewBracket()).toBe(false);
        // Filled: the legs are cancelled and the instrument is free; the signal is never traded again
        x.position = {size: 0, leverage: 1, floating_profit_loss: 0};
        await poll(tl, x, 10210);
        expect(x.live.size).toBe(0);
        expect(tl.activeBracket).toBeNull();
        expect(tl._finishedUids.has(UID)).toBe(true);
        expect(x.closeOpenPosition).not.toHaveBeenCalled();
        await poll(tl, x, 10210);
        expect(placed(x, 'tstop').length).toBe(1);
    });

    test('a close that fills at once (live): legs cancelled and the bracket released in the same poll', async () => {
        const {x, tl, reveal} = await setup();
        x.onMarket = () => {
            x.position = {size: 0, leverage: 1, floating_profit_loss: 0};
        };
        reveal(3);
        await poll(tl, x, 10100);
        expect(x.live.size).toBe(0);
        expect(tl.activeBracket).toBeNull();
    });

    test('the flatten order is rejected: nothing changes, the legs protect, the next poll tries again', async () => {
        const {x, tl, reveal} = await setup();
        x.failPlace.add('tstop');
        reveal(3);
        await poll(tl, x, 10100);
        expect(tl.activeBracket).toMatchObject({state: 'armed'});
        expect(tl._finishedUids.has(UID)).toBe(false);
        expect(stopOf(x)).toBe(9900);
        expect(x.live.has(UID + '|target')).toBe(true);
        x.failPlace.delete('tstop');
        await poll(tl, x, 10100);
        expect(placed(x, 'tstop').length).toBe(2);
        expect(tl.activeBracket).toMatchObject({state: 'closing'});
    });

    test('partly filled: the rest stays protected, then is closed at market after the grace period', async () => {
        const {x, tl, clock, reveal} = await setup();
        tl.bracketReleaseGraceMs = 15000;
        x.onMarket = () => {
            x.position = {size: 10, leverage: 1, floating_profit_loss: 0};
        };
        reveal(3);
        await poll(tl, x, 10100);
        expect(tl.activeBracket).toMatchObject({state: 'closing'});
        expect(x.live.has(UID + '|stop')).toBe(true);
        // An update-driven poll at the same time waits
        await poll(tl, x, 10100);
        expect(x.closeOpenPosition).not.toHaveBeenCalled();
        clock.t += 15000;
        const alert = jest.spyOn(console, 'error').mockImplementation(() => {});
        await poll(tl, x, 10100);
        expect(alert.mock.calls.some((c) => /Time-stop close left position 10 open/.test(c[0]))).toBe(true);
        expect(x.closeOpenPosition).toHaveBeenCalledTimes(1);
        expect(x.position.size).toBe(0);
        expect(x.live.size).toBe(0);
        expect(tl.activeBracket).toBeNull();
        alert.mockRestore();
    });

    test('the stop fills on the same bar before the time stop is checked: no close is sent', async () => {
        const {x, tl, reveal} = await setup();
        reveal(3);
        x.position = {size: 0, leverage: 1, floating_profit_loss: 0};
        x.live.delete(UID + '|stop');
        await tl.handleOrderUpdates([{label: UID + '|stop', order_state: 'filled', filled_amount: 30, amount: 30,
            direction: 'sell'}]);
        expect(placed(x, 'tstop')).toEqual([]);
        expect(x.live.size).toBe(0);
        expect(tl.activeBracket).toBeNull();
    });

    test('the target fills after the close was sent: the bracket ends flat with nothing left resting', async () => {
        const {x, tl, reveal} = await setup();
        tl.bracketReleaseGraceMs = 15000;
        reveal(3);
        await poll(tl, x, 10290);
        expect(tl.activeBracket).toMatchObject({state: 'closing'});
        x.position = {size: 0, leverage: 1, floating_profit_loss: 0};
        x.live.delete(UID + '|target');
        await tl.handleOrderUpdates([{label: UID + '|target', order_state: 'filled', filled_amount: 30, amount: 30,
            direction: 'sell'}]);
        expect(x.live.size).toBe(0);
        expect(tl.activeBracket).toBeNull();
        expect(x.closeOpenPosition).not.toHaveBeenCalled();
    });

    test('a flat or unknown position when due: nothing is sent; the reconcile finishes the bracket', async () => {
        const {x, tl, reveal} = await setup();
        reveal(3);
        x.position = {size: 0, leverage: 1, floating_profit_loss: 0};
        await poll(tl, x, 10100);
        expect(placed(x, 'tstop')).toEqual([]);
        expect(tl.activeBracket).toBeNull();
        const second = await setup();
        second.reveal(3);
        second.x.position = {size: null};
        await second.tl.tradeManager.closeAtTimeStop(UID);
        expect(placed(second.x, 'tstop')).toEqual([]);
    });

    test('never for a position that is not the active bracket\'s, or open against it', async () => {
        const {x, tl} = await setup();
        x.position = {size: -30, leverage: 1, floating_profit_loss: 0};
        expect(await tl.tradeManager.closeAtTimeStop(UID)).toBe(false);
        tl.activeBracket = Object.assign({}, tl.activeBracket, {uid: 'other'});
        x.position = {size: 30, leverage: 1, floating_profit_loss: 0};
        expect(await tl.tradeManager.closeAtTimeStop(UID)).toBe(false);
        expect(placed(x, 'tstop')).toEqual([]);
    });

    test('an entry remainder still resting is cancelled with the close', async () => {
        const x = exchange();
        const clock = {t: T};
        const tl = engine(x, {timeStopBars: 3, exitPlan: 'zone_target'}, clock);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        x.position = {size: 10, leverage: 1, floating_profit_loss: 0};
        await tl.handleOrderUpdates([fill(10, 'open')]);
        x.onMarket = () => {
            x.position = {size: 0, leverage: 1, floating_profit_loss: 0};
        };
        clock.t = T + 4 * MIN;
        tl.closedBars = barsFromLows([10000, 10000, 10000], T);
        await poll(tl, x, 10010);
        expect(placed(x, 'tstop').map((c) => c[2])).toEqual([10]);
        expect(x.live.size).toBe(0);
        expect(tl.activeBracket).toBeNull();
    });

    test('a cancel that fails after the close holds the instrument until the next poll cancels it', async () => {
        const {x, tl, reveal} = await setup();
        x.onMarket = () => {
            x.position = {size: 0, leverage: 1, floating_profit_loss: 0};
        };
        x.failCancel.add('target');
        const alert = jest.spyOn(console, 'error').mockImplementation(() => {});
        reveal(3);
        await poll(tl, x, 10100);
        expect(tl.activeBracket).toMatchObject({state: 'cleanup'});
        x.failCancel.clear();
        await poll(tl, x, 10100);
        expect(tl.activeBracket).toBeNull();
        expect(x.live.size).toBe(0);
        alert.mockRestore();
    });

    test('restart with an open position: the count starts when the new process first sees the legs', async () => {
        const {x, clock} = await setup();
        // A new process, long after the fill: it adopts the bracket and counts from now, so the stop comes late,
        // never early
        clock.t = T + 60 * MIN;
        const tl = engine(x, {timeStopBars: 3}, clock);
        const warn = jest.spyOn(console, 'error').mockImplementation(() => {});
        tl.closedBars = barsFromLows(new Array(60).fill(10050), T);
        await poll(tl, x, 10100);
        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
        expect(tl.tradeManager._filledAt.get(UID)).toBe(T + 60 * MIN);
        expect(placed(x, 'tstop')).toEqual([]);
        tl.closedBars = barsFromLows(new Array(63).fill(10050), T);
        clock.t = T + 63 * MIN;
        await poll(tl, x, 10100);
        expect(placed(x, 'tstop').length).toBe(1);
        warn.mockRestore();
    });

    test('off (timeStopBars 0 or missing): never sent, however long the trade is open', async () => {
        for (const params of [{}, {timeStopBars: 0}]) {
            const x = exchange();
            const clock = {t: T};
            const tl = engine(x, params, clock);
            await filled(tl, x);
            clock.t = T + 500 * MIN;
            tl.closedBars = barsFromLows(new Array(500).fill(10050), T);
            await poll(tl, x, 10100);
            expect(placed(x, 'tstop')).toEqual([]);
            expect(tl.activeBracket).toMatchObject({state: 'armed'});
        }
    });

    test('a host without closed bars never triggers the time stop', async () => {
        const {x, tl, reveal} = await setup();
        reveal(10);
        tl.getClosedBars = undefined;
        await poll(tl, x, 10100);
        expect(placed(x, 'tstop')).toEqual([]);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// The trade log names the exit
// ---------------------------------------------------------------------------------------------------------------

describe('trade log exit reason', () => {
    const LINEAR = {name: 'X', inverse: false, settlementCurrency: 'USDC'};
    const TUID = 'S:90|E:100|T:130|1700000000|1700000100';
    const row = (time, label, direction, price, position, orderId) => ({type: 'fill', time: time, label: label,
        order_id: orderId, direction: direction, price: price, amount: 2, liquidity: 'taker', fee: 0,
        realized_pnl: 0, instrument: 'X', currency: 'USDC', position: position, equity: 0});
    const requests = [{time: T, method: 'placeOrder', args: ['X', 'buy_limit', 2, 100, `${TUID}|entry`, false]}];

    test('a `|tstop` fill is time_stop; the existing reasons are unchanged', () => {
        const entry = row(T + MIN, `${TUID}|entry`, 'buy', 100, 2, 'SIM-1');
        const reason = (label) => buildTradeLog({ledger: [entry, row(T + 5 * MIN, label, 'sell', 101, 0, 'SIM-2')],
            requests: requests, spec: LINEAR}).trades[0].exit_reason;
        expect(reason(`${TUID}|tstop`)).toBe('time_stop');
        expect(reason(`${TUID}|target`)).toBe('target');
        expect(reason(`${TUID}|stop`)).toBe('stop');
        expect(reason('close_position')).toBe('market_flatten');
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Both engine paths: the new exits act on the order side only, so StrategyEngine and TradingLogic decide the same
// trades with each exit on and off
// ---------------------------------------------------------------------------------------------------------------

describe('StrategyEngine and TradingLogic agree with each new exit on and off', () => {
    beforeEach(useFixedClock);
    afterEach(() => jest.useRealTimers());

    const SETTINGS = [{}, {trailMode: 'structure'}, {timeStopBars: 96}, {trailMode: 'structure', timeStopBars: 96}];

    /** The TRADE fixture assessed by TradingLogic, and the same inputs in StrategyEngine's terms (Plan #2). */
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

    test.each(SETTINGS)('%j: the same bracket from both, and the same as with both exits off', (params) => {
        const off = both({});
        const on = both(params);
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

    test.each([
        ['structure trail', {trailMode: 'structure', exitPlan: 'zone_target'}],
        ['time stop', {timeStopBars: 2}],
        ['both', {trailMode: 'structure', timeStopBars: 2}]
    ])('%s: every entry fill gets its stop, and no position is left unprotected', async (name, params) => {
        const result = await replay(params);
        const places = result.requests.filter((r) => r.method === 'placeOrder');
        const fills = result.ledger.filter((e) => e.type === 'fill' && /\|entry$/.test(e.label || ''));
        expect(fills.length).toBeGreaterThan(0);
        for (const e of fills) {
            expect(places.some((r) => r.args[4] === e.label.replace(/\|entry$/, '|stop'))).toBe(true);
        }
        expect(errorSpy.mock.calls.filter((call) => /POSITION UNPROTECTED/.test(call[0] + ''))).toEqual([]);
        expect(result.requests.filter((r) => r.method === 'closeOpenPosition')).toEqual([]);
        // A time-stop close is always reduce_only, and the position ends flat
        for (const r of places.filter((q) => /\|tstop$/.test(q.args[4]))) {
            expect(r.args[5]).toBe(true);
        }
    });

    test('price goes nowhere after the fill: the time stop closes the trade, named time_stop', async () => {
        // Boring bars between 101 and 103: neither the stop (99.5) nor the target (105.5) is reached
        const drift = (path) => path.base(8, 101.5, 102.5);
        const off = await replay({}, drift);
        expect(off.requests.some((r) => /\|tstop$/.test(r.args[4] + ''))).toBe(false);
        const result = await replay({timeStopBars: 2}, drift);
        const closes = result.requests.filter((r) => r.method === 'placeOrder' && /\|tstop$/.test(r.args[4]));
        expect(closes.map((r) => [r.args[1], r.args[2], r.args[5]])).toEqual([['sell_market', 30, true]]);
        const {trades} = buildTradeLog({ledger: result.ledger, requests: result.requests,
            spec: {inverse: true, settlementCurrency: 'BTC'}});
        expect(trades.map((t) => t.exit_reason)).toEqual(['time_stop']);
        const fills = result.ledger.filter((e) => e.type === 'fill');
        expect(fills[fills.length - 1]).toMatchObject({label: closes[0].args[4], position: 0});
        // Nothing of the bracket is left to fill afterwards
        const uid = closes[0].args[4].replace(/\|tstop$/, '');
        for (const role of ['stop', 'target', 'entry']) {
            expect(result.requests.some((r) => r.method === 'cancelByLabel' && r.args[0] === `${uid}|${role}`))
                .toBe(true);
        }
        expect(errorSpy.mock.calls.filter((call) => /POSITION UNPROTECTED/.test(call[0] + ''))).toEqual([]);
    });

    test('a swing low after the fill: the structure trail moves the stop, and the trade exits on it', async () => {
        // Up to 104, a pullback to a swing low near 102.5, up to 105, then down through the moved stop
        const swing = (path) => path.ramp(104, 3).ramp(102.5, 2).ramp(104, 2).ramp(105, 2).ramp(101, 4);
        const result = await replay({trailMode: 'structure', exitPlan: 'zone_target'}, swing);
        const edits = result.requests.filter((r) => r.method === 'editStopOrder');
        expect(edits.length).toBeGreaterThan(0);
        expect(edits.every((r) => r.args[2] > 99.5)).toBe(true);
        const {trades} = buildTradeLog({ledger: result.ledger, requests: result.requests,
            spec: {inverse: true, settlementCurrency: 'BTC'}});
        expect(trades.map((t) => t.exit_reason)).toEqual(['trail_stop']);
        expect(trades[0].exit_price).toBeGreaterThan(101);
    });

    test('off: the replay is byte-identical with the keys missing, at 0, and trail off', async () => {
        const a = await replay({});
        const b = await replay({timeStopBars: 0, trailMode: 'off'});
        expect(b.ledgerHash).toBe(a.ledgerHash);
        expect(hashJson(b.requests)).toBe(hashJson(a.requests));
        expect(hashJson(b.decisions)).toBe(hashJson(a.decisions));
    });
});
