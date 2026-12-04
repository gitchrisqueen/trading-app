/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Characterisation tests (issue #52): bar loading and the bar map (getAPIBars, addBarToMap,
// removeFirstBarFromMap, addSubscribedBarToMap), plus init() and the bar callback it subscribes.

const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, HTF, ITF, LTF, INSTRUMENT, LEGACY_RULES, LEGACY_ZONES, LEGACY_SCORING} =
    require('./fixtures/harness');

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

function keyIndexes(map) {
    return [...map.keys()].map((t) => (t - f.T0) / f.MINUTE);
}

describe('getAPIBars', () => {
    test('LTF: one request covering the last 3 days, every bar added to the map', async () => {
        const {tl, connector} = makeLogic({connector: {bars: {[`${INSTRUMENT}|${LTF}`]: f.DBR}}});
        tl.barMap.set(LTF, new Map());
        await tl.getAPIBars(LTF);
        expect(connector.callsTo('getBars').map((c) => c.args)).toEqual(
            [[INSTRUMENT, f.NOW - 3 * 24 * 60 * f.MINUTE, f.NOW, LTF]]);
        expect(keyIndexes(tl.barMap.get(LTF))).toEqual([0, 1, 2, 3, 4, 5]);
    });

    test('HTF: about 3 months split into requests of at most 5000 bars', async () => {
        const {tl, connector} = makeLogic();
        tl.barMap.set(HTF, new Map());
        await tl.getAPIBars(HTF);
        const from = f.NOW - 60 * 24 * 31 * 3 * f.MINUTE;
        const delta = 15 * f.MINUTE * 5000;
        expect(connector.callsTo('getBars').map((c) => c.args)).toEqual([
            [INSTRUMENT, from, from + delta - 15 * f.MINUTE, HTF],
            [INSTRUMENT, from + delta, f.NOW, HTF]
        ]);
    });

    test('ITF: the last 31 days', async () => {
        const {tl, connector} = makeLogic();
        tl.barMap.set(ITF, new Map());
        await tl.getAPIBars(ITF);
        expect(connector.callsTo('getBars')[0].args[1]).toBe(f.NOW - 60 * 24 * 31 * f.MINUTE);
    });

    test('an explicit range is used, with the end clamped to now', async () => {
        const {tl, connector} = makeLogic();
        tl.barMap.set(LTF, new Map());
        await tl.getAPIBars(LTF, f.T0, f.NOW + f.MINUTE);
        expect(connector.callsTo('getBars').map((c) => c.args)).toEqual([[INSTRUMENT, f.T0, f.NOW, LTF]]);
    });

    test('a timeframe that is not HTF, ITF or LTF asks for the last 1 bar-interval only', async () => {
        const {tl, connector} = makeLogic();
        tl.barMap.set(30, new Map());
        await tl.getAPIBars(30);
        expect(connector.callsTo('getBars').map((c) => c.args)).toEqual(
            [[INSTRUMENT, f.NOW - f.MINUTE, f.NOW, 30]]);
    });
});

describe('addBarToMap', () => {
    test('returns true for a new bar time and false for an update', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}});
        expect(tl.addBarToMap(LTF, f.bar(6, 1, 2, 0, 1))).toBe(true);
        const updated = f.bar(6, 1, 3, 0, 2);
        expect(tl.addBarToMap(LTF, updated)).toBe(false);
        expect(tl.barMap.get(LTF).get(updated.time)).toBe(updated);
        expect(tl.barMap.get(LTF).size).toBe(7);
    });
});

// The eviction rule before #134 (every bar from the oldest known zone onward). It still applies under any legacy rule
// set, so these tests run under `scoringRules: 'legacy'`; the rule under the spec rules is tested in
// engine.boundedbars.unit.test.js.
describe('removeFirstBarFromMap', () => {
    test('removes the oldest bar of that timeframe and nothing else', () => {
        // T11: it used to delete from this.barMap, keyed by timeframe, so no bar was ever evicted.
        const {tl} = makeLogic({bars: {[LTF]: f.DBR, [ITF]: f.DBR}, logic: LEGACY_SCORING});
        expect(tl.removeFirstBarFromMap(LTF)).toBe(true);
        expect(keyIndexes(tl.barMap.get(LTF))).toEqual([1, 2, 3, 4, 5]);
        expect(keyIndexes(tl.barMap.get(ITF))).toEqual([0, 1, 2, 3, 4, 5]);
        expect(tl.barMap.has(LTF)).toBe(true);
    });

    test('picks the oldest bar by time, not by insertion order', () => {
        const {tl} = makeLogic({bars: {[LTF]: [f.DBR[3], f.DBR[1], f.DBR[2]]}, logic: LEGACY_SCORING});
        tl.removeFirstBarFromMap(LTF);
        expect(keyIndexes(tl.barMap.get(LTF))).toEqual([3, 2]);
    });

    test('keeps every bar from a known zone\'s first leg-in bar on', () => {
        // T19: two flat bars, then the DBR (rows shifted by 2): leg-in bars 2-3, base 4-5, leg-out 6-7. A spec
        // zone keeps its bars from its first leg-in bar, so a rescan can find it again with its legs.
        const flat = (i) => f.bar(i, 50, 51, 49, 50.2);
        const shifted = f.DBR.map((b, i) => f.bar(i + 2, b.open, b.high, b.low, b.close));
        const {tl} = makeLogic({bars: {[LTF]: [flat(0), flat(1)].concat(shifted)}, price: 105,
            logic: LEGACY_SCORING});
        tl.assessTimeFrame(LTF); // one zone: base bars 4-5, leg-in from bar 2
        expect(tl.removeFirstBarFromMap(LTF)).toBe(true); // bar 0
        expect(tl.removeFirstBarFromMap(LTF)).toBe(true); // bar 1
        expect(tl.removeFirstBarFromMap(LTF)).toBe(false); // bar 2 is the zone's first leg-in bar
        expect(keyIndexes(tl.barMap.get(LTF))).toEqual([2, 3, 4, 5, 6, 7]);
    });

    test('legacy detection: keeps a bar that a known base still needs', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 105, logic: LEGACY_ZONES});
        tl.assessTimeFrame(LTF); // one base, first bar 2
        expect(tl.removeFirstBarFromMap(LTF)).toBe(true); // bar 0
        expect(tl.removeFirstBarFromMap(LTF)).toBe(true); // bar 1
        expect(tl.removeFirstBarFromMap(LTF)).toBe(false); // bar 2 is the base's first bar
        expect(keyIndexes(tl.barMap.get(LTF))).toEqual([2, 3, 4, 5]);
    });

    test('logs the timeframe and the bar count when it keeps a bar for a zone', () => {
        // T19: the zone's first leg-in bar (0) is the oldest bar, so nothing is trimmed
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 105});
        tl.assessTimeFrame(LTF);
        const log = jest.spyOn(tl, 'log').mockImplementation(() => {});
        expect(tl.removeFirstBarFromMap(LTF)).toBe(false);
        expect(log).toHaveBeenCalledWith(expect.stringContaining(`timeframe ${LTF} not trimmed`));
        expect(log).toHaveBeenCalledWith(expect.stringContaining('Bars held: 6'));
    });

    test('an empty bar map removes nothing', () => {
        const {tl} = makeLogic();
        tl.barMap.set(LTF, new Map());
        expect(tl.removeFirstBarFromMap(LTF)).toBe(false);
    });
});

describe('addSubscribedBarToMap', () => {
    const update = (i, close) => ({
        status: 'ok', tick: f.T0 + i * f.MINUTE, open: 1, high: close + 1, low: 0, close: close
    });

    test('a new tick adds a bar (volume dropped) and returns true', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}});
        expect(tl.addSubscribedBarToMap(LTF, Object.assign({volume: 5}, update(6, 2)))).toBe(true);
        expect(tl.barMap.get(LTF).get(f.T0 + 6 * f.MINUTE)).toEqual(
            {time: f.T0 + 6 * f.MINUTE, open: 1, high: 3, low: 0, close: 2});
    });

    // Boring bars at the same level: no exciting bar, so no base and no zone to protect.
    const flat = (i) => f.bar(i, 50, 51, 49, 50.2);

    test('the map keeps the size it was loaded with: each new bar evicts the oldest', () => {
        // T11: retention rule in the code is one bar out for one bar in.
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, logic: LEGACY_SCORING});
        for (let i = 6; i < 10; i++) {
            expect(tl.addSubscribedBarToMap(LTF, update(i, 2))).toBe(true);
        }
        expect(keyIndexes(tl.barMap.get(LTF))).toEqual([4, 5, 6, 7, 8, 9]);
    });

    test('an update to a known tick evicts nothing', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}});
        tl.addSubscribedBarToMap(LTF, update(5, 50));
        expect(tl.barMap.get(LTF).size).toBe(6);
    });

    test('a long run of new bars holds the count steady when no zone needs the old bars', () => {
        const {tl} = makeLogic({bars: {[LTF]: [f.bar(0, 10, 11, 0, 1), f.bar(1, 1, 12, 0, 11)]},
            logic: LEGACY_SCORING});
        for (let i = 2; i < 52; i++) {
            tl.addSubscribedBarToMap(LTF, update(i, i % 2 ? 2 : 10));
            tl.assessTimeFrame(LTF);
        }
        expect(tl.barMap.get(LTF).size).toBe(2);
    });

    test('legacy detection: bars a zone needs are kept, so freshness matches a map that never evicts', () => {
        const live = makeLogic({bars: {[LTF]: f.DBR}, price: 110, logic: LEGACY_ZONES});
        const reference = makeLogic({bars: {[LTF]: f.DBR}, price: 110, logic: LEGACY_ZONES});
        live.tl.assessTimeFrame(LTF);
        const tail = f.DBR_FULL_RETEST.slice(6).concat([flat(9), flat(10), flat(11), flat(12)]);
        for (const b of tail) {
            live.tl.addSubscribedBarToMap(LTF, {status: 'ok', tick: b.time, open: b.open, high: b.high,
                low: b.low, close: b.close});
            live.tl.assessTimeFrame(LTF);
            reference.tl.addBarToMap(LTF, b);
        }
        reference.tl.assessTimeFrame(LTF);
        const zone = live.tl.getBasesTimeFrame(LTF)[0];
        expect(live.tl.getZoneTouchCount(zone, LTF)).toBe(reference.tl.getZoneTouchCount(zone, LTF));
        // bar 7 enters the zone and bar 8 leaves it: one visit (T20; the legacy count was 3). Bar 9 and later are
        // further below
        expect(live.tl.getZoneTouchCount(zone, LTF)).toBe(1);
        expect(live.tl.isFreshZone(zone, LTF)).toBe(false);
        // The zones are the same bars. Their stored measures (T21) can differ in the ATR of the newest, still forming
        // base: this fixture is shorter than the 14-bar ATR window, so the live map's evicted bars are missing from
        // that average. The map that never evicts is the reference for everything else.
        const barsOnly = (maps) => Object.fromEntries(Object.entries(maps).map(([name, map]) =>
            [name, [...map].map(([key, zone]) => [key, Array.from(zone)])]));
        expect(barsOnly(live.tl.zoneMap.get(LTF))).toEqual(barsOnly(reference.tl.zoneMap.get(LTF)));
        expect(keyIndexes(live.tl.barMap.get(LTF))).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    });

    test('an invalidated zone is reported once and no longer holds bars back (T19)', () => {
        // DBR, then the full retest (bars 6-8: a second DBR with a one-candle base at bar 7), then flat bars
        // closing at 50.2, below both distal lines (88 and 89): bar 9 invalidates both zones (spec section 5.1).
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 110, logic: LEGACY_SCORING});
        tl.assessTimeFrame(LTF);
        const tail = f.DBR_FULL_RETEST.slice(6).concat([flat(9), flat(10), flat(11), flat(12)]);
        const sizes = [];
        for (const b of tail) {
            tl.addSubscribedBarToMap(LTF, {status: 'ok', tick: b.time, open: b.open, high: b.high,
                low: b.low, close: b.close});
            tl.assessTimeFrame(LTF);
            sizes.push(tl.barMap.get(LTF).size);
        }
        // Bars 6 to 9 are added while a zone still holds bar 0; after bar 9 no zone is left, so each later bar
        // evicts the oldest one and the map holds 10 bars
        expect(sizes).toEqual([7, 8, 9, 10, 10, 10, 10]);
        expect(tl.getBasesTimeFrame(LTF)).toEqual([]);
        expect(tl.getInvalidatedZones(LTF).map((z) => [(z.zoneTime - f.T0) / f.MINUTE, z.reason])).toEqual([
            [2, 'close beyond distal'], [7, 'close beyond distal']]);
    });

    test('an update to the last tick replaces it and returns false', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}});
        expect(tl.addSubscribedBarToMap(LTF, update(5, 50))).toBe(false);
        expect(tl.barMap.get(LTF).get(f.T0 + 5 * f.MINUTE).close).toBe(50);
    });

    test('no_data returns undefined and changes nothing', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}});
        expect(tl.addSubscribedBarToMap(LTF, {status: 'no_data'})).toBeUndefined();
        expect(tl.barMap.get(LTF).size).toBe(6);
    });
});

describe('bar map helpers', () => {
    test('getFirstBar / getLastBar / getBars with a range', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.TRADE}});
        expect(tl.getFirstBar(LTF)).toBe(f.TRADE[0]);
        expect(tl.getLastBar(LTF)).toBe(f.TRADE[12]);
        expect(tl.getBars(LTF, f.TRADE[3].time, f.TRADE[5].time)).toEqual(f.TRADE.slice(3, 6));
    });
});

describe('init and the subscribed callbacks (legacy market setup: orders to the dated future)', () => {
    // These tests were written for the pre-T25 setup, where the LTF reads the most liquid dated future. They select
    // `marketSetup: 'legacy'` explicitly (a backtest-only mode) so they keep pinning exactly that behaviour; the
    // 'spec' setup has its own tests in market.unit.test.js and the describe block below.
    const DATED = 'BTC-29DEC23';

    function initLogic(itfBars, logic) {
        const bars = {
            [`BTC-PERPETUAL|${HTF}`]: f.CURVE,
            [`BTC-PERPETUAL|${ITF}`]: itfBars,
            [`${DATED}|${LTF}`]: f.TRADE
        };
        const instruments = new Map([
            ['BTC-PERPETUAL', {volume: 1, open_interest: 9}],
            [DATED, {volume: 5, open_interest: 1}]
        ]);
        const options = Object.assign({}, logic, {backtest: true});
        options.params = Object.assign({marketSetup: 'legacy'}, options.params);
        const {tl, connector} = makeLogic({connector: {bars: bars, instruments: instruments}, logic: options});
        // makeLogic sets a single-instrument map; init builds its own
        tl.insturmentTimeframeMap = new Map();
        connector.setPrice('BTC-PERPETUAL', f.CURVE_PRICES.equilibrium);
        connector.setPrice(DATED, f.TRADE_PRICE);
        return {tl, connector};
    }

    test('loads bars, sets curve and trend, and subscribes per timeframe', async () => {
        const {tl, connector} = initLogic(f.TREND.up);
        await tl.init();
        expect(connector.callsTo('subscribeBars').map((c) => [c.args[0], c.args[1]])).toEqual(
            [['BTC-PERPETUAL', HTF], ['BTC-PERPETUAL', ITF], [DATED, LTF]]);
        expect(connector.callsTo('subscribeOrderUpdates').map((c) => c.args[0])).toEqual([DATED]);
        expect(tl.getCurve()).toBe('Equal');
        expect(tl.getTrend()).toBe('Uptrend');
        expect(tl.barMap.get(LTF).size).toBe(f.TRADE.length);
    });

    test('legacy market setup: zones come from the perpetual, orders go to the dated future', async () => {
        // The pre-T25 behaviour (plan section 4, Instruments), kept for A/B comparison in backtests.
        const {tl} = initLogic(f.TREND.up);
        await tl.init();
        // HTF and ITF read BTC-PERPETUAL; the LTF, where orders go,
        // is the most liquid dated future.
        expect([tl.getInstrumentByTimeFrame(HTF), tl.getInstrumentByTimeFrame(ITF), tl.getInstrumentByTimeFrame(LTF)])
            .toEqual(['BTC-PERPETUAL', 'BTC-PERPETUAL', DATED]);
    });

    test('an unknown ITF trend is Wait: no error, every timeframe subscribes, new bars are handled', async () => {
        // Fixed by T22 (before it, determineTrades threw on an unknown trend; see the legacy test below)
        const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
        const {tl, connector} = initLogic(f.TREND.tooShort);
        await expect(tl.init()).resolves.toBeUndefined();
        expect(connector.callsTo('subscribeBars').map((c) => c.args[1])).toEqual([HTF, ITF, LTF]);
        expect(tl.getTrend()).toBe('UNKOWN');
        await expect(connector.emitBar(DATED, LTF,
            {status: 'ok', tick: f.T0 + 13 * f.MINUTE, open: 105, high: 106, low: 104, close: 105.5}))
            .resolves.toBe(true);
        expect(tl.getQueuedOrders().size).toBe(0);
        expect(errors).not.toHaveBeenCalled();
        errors.mockRestore();
    });

    test('legacy rules: an unknown ITF trend does not stop init: the error is logged and every timeframe ' +
        'subscribes', async () => {
        // Fixed by T10 (was KNOWN DEFECT: init rejected). Under the legacy rules determineTrades still throws on
        // an unknown trend; the event queue catches it per event and logs it even with debug off.
        const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
        const {tl, connector} = initLogic(f.TREND.tooShort, LEGACY_RULES);
        await expect(tl.init()).resolves.toBeUndefined();
        expect(connector.callsTo('subscribeBars').map((c) => c.args[1])).toEqual([HTF, ITF, LTF]);
        expect(errors).toHaveBeenCalledTimes(2);
        expect(errors.mock.calls[0][0]).toMatch(/ERROR Event startupAssess:1 failed: Error: Trend is not known/);
        expect(errors.mock.calls[1][0]).toBe('[TradingLogic.js] ERROR Startup finished with failed events: ' +
            'startupAssess:1. The engine is running; each failure is logged above');

        // A new LTF bar throws in determineTrades: logged, but its open-orders poll still runs
        const polls = connector.callsTo('getOpenOrders').length;
        await expect(connector.emitBar(DATED, LTF,
            {status: 'ok', tick: f.T0 + 13 * f.MINUTE, open: 105, high: 106, low: 104, close: 105.5}))
            .resolves.toBe(false);
        expect(errors).toHaveBeenCalledTimes(3);
        expect(errors.mock.calls[2][0]).toMatch(/ERROR Event bar:1 failed: Error: Trend is not known/);
        expect(connector.callsTo('getOpenOrders').length).toBe(polls + 1);

        // An update to the forming LTF bar does not re-assess, so it succeeds; later events still run
        await expect(connector.emitBar(DATED, LTF,
            {status: 'ok', tick: f.T0 + 13 * f.MINUTE, open: 105, high: 107, low: 104, close: 106}))
            .resolves.toBe(true);
        await expect(connector.emitOrderUpdate(DATED, [])).resolves.toBe(true);
        expect(connector.callsTo('getOpenOrders').length).toBe(polls + 3);
        expect(errors).toHaveBeenCalledTimes(3);
        errors.mockRestore();
    });

    test('init refuses the legacy rules outside a backtest', async () => {
        const {tl} = initLogic(f.TREND.up);
        tl.params.contextRules = 'legacy';
        tl.isBacktest = false;
        await expect(tl.init()).rejects.toThrow(/legacy.*backtest/);
    });

    test('a new LTF bar is added, queued orders are tried and open orders are polled', async () => {
        const {tl, connector} = initLogic(f.TREND.up);
        await tl.init();
        const placeQueued = jest.spyOn(tl, 'placeQueuedBracketOrders');
        const polls = connector.callsTo('getOpenOrders').length;
        await connector.emitBar(DATED, LTF,
            {status: 'ok', tick: f.T0 + 13 * f.MINUTE, open: 105, high: 106, low: 104, close: 105.5});
        expect(tl.barMap.get(LTF).has(f.T0 + 13 * f.MINUTE)).toBe(true);
        expect(placeQueued).toHaveBeenCalledTimes(1);
        expect(connector.callsTo('getOpenOrders').length).toBe(polls + 1);
    });

    test('a new HTF bar re-assesses the HTF but does not poll orders', async () => {
        const {tl, connector} = initLogic(f.TREND.up);
        await tl.init();
        const assess = jest.spyOn(tl, 'assessTimeFrame');
        const polls = connector.callsTo('getOpenOrders').length;
        await connector.emitBar('BTC-PERPETUAL', HTF,
            {status: 'ok', tick: f.T0 + 11 * f.MINUTE, open: 102, high: 103, low: 101, close: 102.5});
        expect(assess).toHaveBeenCalledWith(HTF);
        expect(connector.callsTo('getOpenOrders').length).toBe(polls);
    });

    test('an order update and a bar poll open orders one after the other, never at the same time', async () => {
        // Fixed by T10 (was KNOWN DEFECT: both handlers were inside handleOpenOrders at once).
        const {tl, connector} = initLogic(f.TREND.up);
        await tl.init();
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        const polls = connector.callsTo('getOpenOrders').length;
        connector.getOpenOrders = async function () {
            this._record('getOpenOrders', arguments);
            await gate;
            return {result: []};
        };
        const a = connector.emitOrderUpdate(DATED, []);
        const b = connector.emitBar(DATED, LTF,
            {status: 'ok', tick: f.T0 + 5 * f.MINUTE, open: 101, high: 112, low: 100, close: 111});
        await new Promise((resolve) => setImmediate(resolve));
        // only the order update is inside handleOpenOrders; the bar waits in the queue
        expect(connector.callsTo('getOpenOrders').length).toBe(polls + 1);
        expect(tl.getEventQueueLength()).toBe(1);
        release();
        await expect(Promise.all([a, b])).resolves.toEqual([true, true]);
        expect(connector.callsTo('getOpenOrders').length).toBe(polls + 2);
    });
});

describe('bounded bar maps (issue #134)', () => {
    // Not a spec rule: no document states how long a zone is kept, and none is added. Since #134 no reader needs the
    // bars behind an old zone (see TradingLogic.getRetainedFromTime), so under the spec rules the bar map holds its
    // loaded size while the zone stays. Before #134 every bar from the oldest known zone onward was kept, and this
    // test was a test.failing spec rule.
    // One cycle per four bars, each 20 higher: a drop, a boring base, two rallies. Each cycle is a DBR demand zone
    // that later prices never reach, so every zone stays valid and fresh.
    function cycle(k) {
        const b = 100 + 20 * k;
        const i = 4 * k;
        return [f.bar(i, b + 10, b + 11, b, b + 1), f.bar(i + 1, b + 1, b + 2.5, b - 0.5, b + 1.5),
            f.bar(i + 2, b + 1.5, b + 12, b + 1, b + 11), f.bar(i + 3, b + 11, b + 31, b + 10, b + 30)];
    }

    test('the bar map holds its loaded size even while an old zone exists', () => {
        const clock = {t: f.T0 + 24 * f.MINUTE, now() { return this.t; }};
        let loaded = [];
        for (let k = 0; k < 6; k++) {
            loaded = loaded.concat(cycle(k));
        }
        const {tl, connector} = makeLogic({bars: {[LTF]: loaded}, price: 220, logic: {clock: clock}});
        tl.barMapFloor.set(LTF, loaded.length); // what init records after loading the bars
        tl.assessTimeFrame(LTF);
        const firstZone = tl.getBasesTimeFrame(LTF)[0][0].time;
        const sizes = [];
        for (let k = 6; k < 40; k++) {
            for (const b of cycle(k)) {
                clock.t = b.time + f.MINUTE;
                connector.setPrice(INSTRUMENT, b.close);
                tl.addSubscribedBarToMap(LTF, {status: 'ok', tick: b.time, open: b.open, high: b.high, low: b.low,
                    close: b.close});
                tl.assessTimeFrame(LTF);
                sizes.push(tl.barMap.get(LTF).size);
            }
        }
        // Every zone, the first included, is still known; the bars behind the first one are gone
        expect(tl.getBasesTimeFrame(LTF)).toHaveLength(40);
        expect(tl.getBasesTimeFrame(LTF)[0][0].time).toBe(firstZone);
        expect(tl.getOldestBarTime(LTF)).toBeGreaterThan(firstZone);
        expect(new Set(sizes)).toEqual(new Set([24]));
    });
});

describe('init under the spec market setup (decision D1, T25)', () => {
    const DATED = 'BTC-29DEC23';

    // A dated future that is more liquid than the perpetual must not attract any order or subscription
    function specLogic(extra) {
        const bars = {
            [`BTC-PERPETUAL|${HTF}`]: f.CURVE,
            [`BTC-PERPETUAL|${ITF}`]: f.TREND.up,
            [`BTC-PERPETUAL|${LTF}`]: f.TRADE
        };
        const instruments = new Map([
            ['BTC-PERPETUAL', {volume: 1, open_interest: 9}],
            [DATED, {volume: 5, open_interest: 1}]
        ]);
        const made = makeLogic(Object.assign({connector: {bars: bars, instruments: instruments}}, extra));
        made.tl.insturmentTimeframeMap = new Map();
        made.connector.setPrice('BTC-PERPETUAL', f.CURVE_PRICES.equilibrium);
        return made;
    }

    test('every bar subscription, the order subscription and the position subscription use BTC-PERPETUAL', async () => {
        const {tl, connector} = specLogic();
        await tl.init();
        expect(connector.callsTo('subscribeBars').map((c) => [c.args[0], c.args[1]])).toEqual(
            [['BTC-PERPETUAL', HTF], ['BTC-PERPETUAL', ITF], ['BTC-PERPETUAL', LTF]]);
        expect(connector.callsTo('subscribeOrderUpdates').map((c) => c.args[0])).toEqual(['BTC-PERPETUAL']);
        expect(connector.callsTo('setupPositionSubscriptions').map((c) => c.args[0])).toEqual(['BTC-PERPETUAL']);
        const barInstruments = new Set(connector.callsTo('getBars').map((c) => c.args[0]));
        expect([...barInstruments]).toEqual(['BTC-PERPETUAL']);
        expect([HTF, ITF, LTF].map((tf) => tl.getInstrumentByTimeFrame(tf)))
            .toEqual(['BTC-PERPETUAL', 'BTC-PERPETUAL', 'BTC-PERPETUAL']);
        expect(tl.getInstrumentByTimeFrame('anything')).toBe('BTC-PERPETUAL');
        expect(tl.getSizingSpec()).not.toBeNull();
    });

    test('the instrument is a parameter: another listed instrument is used everywhere', async () => {
        const {tl, connector} = specLogic({logic: {params: {instrument: DATED}}});
        connector.bars[`${DATED}|${HTF}`] = f.CURVE;
        connector.bars[`${DATED}|${ITF}`] = f.TREND.up;
        connector.bars[`${DATED}|${LTF}`] = f.TRADE;
        connector.setPrice(DATED, f.CURVE_PRICES.equilibrium);
        await tl.init();
        expect(connector.callsTo('subscribeBars').map((c) => c.args[0])).toEqual([DATED, DATED, DATED]);
        expect(connector.callsTo('subscribeOrderUpdates').map((c) => c.args[0])).toEqual([DATED]);
        expect(connector.callsTo('getInstrumentSpec').map((c) => c.args[0]).every((i) => i === DATED)).toBe(true);
    });

    test('an order is placed on BTC-PERPETUAL, not on the more liquid dated future', async () => {
        const {tl, connector} = specLogic();
        await tl.init();
        jest.spyOn(tl, 'getBracketTradeSize').mockReturnValue({size: 30, reason: null});
        const bracket = tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 9900, 10000, 10300,
            {freshness: 2, strength: 2, time: 2, profitZone: 2});
        const uid = 'S:9900|E:10000|T:10300|1700000000|1700000100';
        await expect(tl.placeBracketOrder(uid, bracket)).resolves.toBe(true);
        const placed = connector.callsTo('placeOrder').map((c) => c.args[0]);
        expect(placed).toEqual(['BTC-PERPETUAL']);
        expect(connector.callsTo('getOpenOrders').every((c) => c.args[0] === 'BTC-PERPETUAL')).toBe(true);
    });

    test('an instrument the connector does not list is refused at start-up, before any subscription', async () => {
        const {tl, connector} = specLogic({logic: {params: {instrument: 'BTC-NOSUCH'}}});
        await expect(tl.init()).rejects.toThrow(/Instrument BTC-NOSUCH is not listed.*BTC-PERPETUAL/);
        expect(connector.callsTo('subscribeBars')).toEqual([]);
        expect(connector.callsTo('subscribeOrderUpdates')).toEqual([]);
        expect(connector.callsTo('setupPositionSubscriptions')).toEqual([]);
    });
});
