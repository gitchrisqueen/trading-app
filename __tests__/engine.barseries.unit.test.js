/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * BarSeries (src/engine/barseries.js, issue #123): every read must give exactly what the old copy-and-sort code
 * gives on a plain Map holding the same entries, through appends, evictions, edits, out-of-order inserts, deletes
 * in the middle, a clock that moves back, and keys the fast path cannot handle.
 */

const {BarSeries, getRange, sortedRange, compareKeys, isRegular} = require('../src/engine/barseries');
const freshness = require('../src/engine/freshness');
const StrategyEngine = require('../src/engine/strategyengine');
const {mulberry32} = require('./fixtures/replay-synthetic');

const MINUTE = 60 * 1000;
const T0 = Date.UTC(2024, 0, 1);

function bar(i, rnd, t = T0 + i * MINUTE) {
    const open = 100 + Math.floor(rnd() * 20);
    const close = 100 + Math.floor(rnd() * 20);
    return {time: t, open, close, high: Math.max(open, close) + Math.floor(rnd() * 3),
        low: Math.min(open, close) - Math.floor(rnd() * 3)};
}

/** A BarSeries and a plain Map with the same entries, changed together. */
function pair() {
    const series = new BarSeries();
    const plain = new Map();
    return {
        series, plain,
        set(k, v) {
            series.set(k, v);
            plain.set(k, v);
        },
        delete(k) {
            expect(series.delete(k)).toBe(plain.delete(k));
        },
    };
}

/** The old touch count: freshness.getZoneTouchCount over the old range of a plain Map. */
function oldTouch(zone, plain, now) {
    return freshness.getZoneTouchCount(zone, sortedRange(plain, zone[zone.length - 1].time, now, now));
}

function seriesTouch(zone, series, now) {
    return StrategyEngine.getZoneTouchCount(zone, series, now);
}

const entries = (m) => [...m.entries()];

describe('ordering', () => {
    test('compareKeys is the default sort order of [key, bar] entries', () => {
        const keys = [1000, 100, 99, 5, 0, 1e12, 1e12 + 1, 10, 2.5, 25];
        const byDefault = keys.map((k) => [k, {time: k}]).sort().map(([k]) => k);
        expect(keys.slice().sort(compareKeys)).toEqual(byDefault);
        expect(compareKeys(7, 7)).toBe(0);
    });

    test('isRegular accepts only 13-digit integer keys equal to the bar time', () => {
        expect(isRegular(T0, {time: T0})).toBe(true);
        expect(isRegular(T0, {time: T0 + 1})).toBe(false);
        expect(isRegular(5, {time: 5})).toBe(false);
        expect(isRegular(T0 + 0.5, {time: T0 + 0.5})).toBe(false);
        expect(isRegular(T0, null)).toBe(false);
        expect(isRegular(T0, 3)).toBe(false);
    });

    test('the constructor takes entries; keys stay in order after out-of-order inserts', () => {
        const rnd = mulberry32(1);
        const bars = [5, 1, 3, 0, 4, 2].map((i) => bar(i, rnd));
        const series = new BarSeries(bars.map((b) => [b.time, b]));
        expect([...series.range(0, Infinity, Infinity).keys()]).toEqual([0, 1, 2, 3, 4, 5].map((i) => T0 + i * MINUTE));
        expect(series.size).toBe(6);
        expect(series instanceof Map).toBe(true);
    });
});

describe('range reads match the old code', () => {
    test('random ranges over a regular series', () => {
        const rnd = mulberry32(2);
        const p = pair();
        for (let i = 0; i < 60; i++) {
            const b = bar(i, rnd);
            p.set(b.time, b);
        }
        expect(p.series.isRegular()).toBe(true);
        const t = (i) => T0 + i * MINUTE;
        const cases = [[0, Infinity, Infinity], [t(10), t(20), t(70)], [t(-5), t(3), t(70)], [t(50), t(80), t(55)],
            [t(30), t(30), t(70)], [t(31), t(30), t(70)], [t(80), t(90), t(70)], [t(10.5), t(12.5), t(70)],
            [t(10), t(20), t(5)], [t(10), t(20), t(-10)]];
        for (const [from, to, now] of cases) {
            expect(entries(getRange(p.series, from, to, now))).toEqual(entries(sortedRange(p.plain, from, to, now)));
            // rangeValues (#134) is the same bars without the Map
            expect(p.series.rangeValues(from, to, now)).toEqual(Array.from(p.series.range(from, to, now).values()));
        }
    });

    test('an empty series throws the same TypeError as the old code', () => {
        expect(() => getRange(new BarSeries(), 0, 1, 1)).toThrow(TypeError);
        expect(() => getRange(new Map(), 0, 1, 1)).toThrow(TypeError);
        expect(() => new BarSeries().touchCount([{time: T0, open: 1, close: 1, high: 1, low: 1}], 1, 1,
            freshness.createTouchCounter, freshness.getZoneTouchCount)).toThrow(TypeError);
    });

    test('irregular keys fall back to the old order, and the fast path returns when they are gone', () => {
        const p = pair();
        // Small keys: string order (1, 10, 2, ...) differs from numeric order
        for (const k of [1, 2, 10, 20, 3]) {
            p.set(k, {time: k, open: 1, close: 2, high: 3, low: 0});
        }
        expect(p.series.isRegular()).toBe(false);
        expect(entries(getRange(p.series, 2, 20, 100))).toEqual(entries(sortedRange(p.plain, 2, 20, 100)));
        for (const k of [1, 2, 10, 20, 3]) {
            p.delete(k);
        }
        expect(p.series.isRegular()).toBe(true);
        // A key that differs from its bar's time, then fixed by an edit
        p.set(T0, {time: T0 + 5, open: 1, close: 2, high: 3, low: 0});
        p.set(T0 + MINUTE, {time: T0 + MINUTE, open: 1, close: 2, high: 3, low: 0});
        expect(p.series.isRegular()).toBe(false);
        expect(entries(getRange(p.series, 0, Infinity, Infinity))).toEqual(entries(sortedRange(p.plain, 0, Infinity,
            Infinity)));
        p.set(T0, {time: T0, open: 1, close: 2, high: 3, low: 0});
        expect(p.series.isRegular()).toBe(true);
        expect(p.series.delete(12345)).toBe(false);
    });

    test('deleting a NaN key removes that key from the order, not the newest one', () => {
        const series = new BarSeries([[1, {time: 1}], [NaN, {time: NaN}], [2, {time: 2}]]);
        expect(series.delete(NaN)).toBe(true);
        expect([...series.range(0, Infinity, Infinity).keys()]).toEqual([1, 2]);
    });

    test('clear empties the series and its order', () => {
        const rnd = mulberry32(3);
        const series = new BarSeries([[T0, bar(0, rnd)], [T0 + MINUTE, bar(1, rnd)]]);
        series.clear();
        expect(series.size).toBe(0);
        expect(series.isRegular()).toBe(true);
        expect(series.firstKey()).toBe(Infinity);
        series.set(T0 + 5 * MINUTE, bar(5, rnd));
        expect(series.firstKey()).toBe(T0 + 5 * MINUTE);
    });
});

describe('touch counts match the old code through every kind of change', () => {
    test('a random sequence of appends, evictions, edits, inserts, deletes and clock moves', () => {
        const rnd = mulberry32(4);
        const p = pair();
        let next = 0;
        for (; next < 40; next++) {
            const b = bar(next, rnd);
            p.set(b.time, b);
        }
        // Zones: runs of bars taken from the series, kept as the same arrays across calls (as the base map does)
        const zonesList = [[0, 3], [5, 7], [12, 13], [20, 24], [30, 31]]
            .map(([a, b]) => Array.from({length: b - a + 1}, (_, i) => p.plain.get(T0 + (a + i) * MINUTE)));
        let now = T0 + next * MINUTE;
        const ops = ['append', 'append', 'append', 'evict', 'edit-last', 'edit-mid', 'insert', 'delete-mid',
            'clock-back', 'none'];
        for (let step = 0; step < 400; step++) {
            const op = ops[Math.floor(rnd() * ops.length)];
            const keys = [...p.plain.keys()].sort((a, b) => a - b);
            if (op === 'append') {
                const b = bar(next++, rnd);
                p.set(b.time, b);
                now = Math.max(now, b.time + MINUTE);
            } else if (op === 'evict' && keys.length > 5) {
                p.delete(keys[0]);
            } else if (op === 'edit-last') {
                const k = keys[keys.length - 1];
                p.set(k, Object.assign(bar(0, rnd), {time: k}));
            } else if (op === 'edit-mid') {
                const k = keys[Math.floor(rnd() * keys.length)];
                p.set(k, Object.assign(bar(0, rnd), {time: k}));
            } else if (op === 'insert') {
                // A bar between two existing minutes (an out-of-order arrival)
                const k = keys[Math.floor(rnd() * keys.length)] + 30000;
                if (!p.plain.has(k)) {
                    p.set(k, bar(0, rnd, k));
                }
            } else if (op === 'delete-mid' && keys.length > 5) {
                p.delete(keys[1 + Math.floor(rnd() * (keys.length - 2))]);
            } else if (op === 'clock-back') {
                now -= Math.floor(rnd() * 5) * MINUTE;
            }
            for (const zone of zonesList) {
                expect(seriesTouch(zone, p.series, now)).toBe(oldTouch(zone, p.plain, now));
            }
            // Ranges too, at the same moment
            const from = T0 + Math.floor(rnd() * next) * MINUTE;
            expect(entries(getRange(p.series, from, now, now))).toEqual(entries(sortedRange(p.plain, from, now, now)));
        }
    });

    test('a zone whose extremes change is recounted', () => {
        const rnd = mulberry32(5);
        const p = pair();
        for (let i = 0; i < 20; i++) {
            const b = bar(i, rnd);
            p.set(b.time, b);
        }
        const now = T0 + 20 * MINUTE;
        const zone = [p.plain.get(T0), p.plain.get(T0 + MINUTE)];
        expect(seriesTouch(zone, p.series, now)).toBe(oldTouch(zone, p.plain, now));
        // The same array with a wider bar in it (zones are never changed by the engine, but the cache must not care)
        zone[0] = Object.assign({}, zone[0], {high: 1000, low: 0});
        expect(seriesTouch(zone, p.series, now)).toBe(oldTouch(zone, p.plain, now));
    });

    test('a count cached over an empty range carries on when bars arrive', () => {
        const rnd = mulberry32(7);
        const p = pair();
        for (let i = 0; i < 10; i++) {
            const b = bar(i, rnd);
            p.set(b.time, b);
        }
        // A zone that ends after the newest bar: the range is empty and nothing is counted yet
        const zone = [bar(15, rnd)];
        const now = T0 + 30 * MINUTE;
        expect(seriesTouch(zone, p.series, now)).toBe(0);
        expect(seriesTouch(zone, p.series, now)).toBe(oldTouch(zone, p.plain, now));
        for (let i = 10; i < 20; i++) {
            const b = bar(i, rnd);
            p.set(b.time, b);
            expect(seriesTouch(zone, p.series, now)).toBe(oldTouch(zone, p.plain, now));
        }
    });

    test('on an irregular series the count uses the old code', () => {
        const p = pair();
        for (const k of [1, 2, 3, 10, 11]) {
            p.set(k, {time: k, open: k, close: k + 1, high: k + 2, low: k - 1});
        }
        const zone = [p.plain.get(1)];
        expect(seriesTouch(zone, p.series, 100)).toBe(oldTouch(zone, p.plain, 100));
    });
});

describe('StrategyEngine.evaluate on a BarSeries', () => {
    const fx = require('./fixtures/candles');
    const {HTF, ITF, LTF} = require('./fixtures/harness');
    const FakeDataConnector = require('../__mocks__/fakeDataConnector');
    const ORDER_TYPES = new FakeDataConnector().getOrderTypes();

    function evaluate(barsByRole, price, asSeries) {
        const bars = {};
        for (const [role, list] of Object.entries(barsByRole)) {
            bars[role] = asSeries ? new BarSeries(list.map((b) => [b.time, b])) : list;
        }
        try {
            return new StrategyEngine({minOddsEnhancerScore: 0}).evaluate({
                timeframes: {HTF, ITF, LTF}, bars: bars, prices: {HTF: price, ITF: price, LTF: price},
                now: fx.NOW, orderTypes: ORDER_TYPES,
            });
        } catch (e) {
            return {error: e.message};
        }
    }

    test.each([
        ['CURVE', 'strongUp', 'DBR', fx.TRADE_PRICE],
        ['TRADE', 'TRADE', 'TRADE', fx.TRADE_PRICE],
        ['CURVE', 'down', 'RBD', fx.CURVE_PRICES.high],
        ['TRADE', 'sideways', 'DBR_FULL_RETEST', fx.CURVE_PRICES.low],
    ])('HTF %s, ITF %s, LTF %s: the same result as on arrays', (h, i, l, price) => {
        const pick = (name) => fx[name] || fx.TREND[name];
        const roles = {HTF: pick(h), ITF: pick(i), LTF: pick(l)};
        expect(evaluate(roles, price, true)).toEqual(evaluate(roles, price, false));
    });
});

describe('TradingLogic eviction on a BarSeries', () => {
    test('removeFirstBarFromMap evicts the oldest bar of a series as it does on a Map', () => {
        const TradingLogic = require('../src/tradinglogic');
        const FakeDataConnector = require('../__mocks__/fakeDataConnector');
        const rnd = mulberry32(6);
        // The eviction rule before #134 (every bar from the oldest zone on), which a legacy rule set keeps; the spec
        // rules keep every bar until a first zone is found (engine.boundedbars.unit.test.js)
        const tl = new TradingLogic(new FakeDataConnector(), false, {backtest: true, params: {scoringRules: 'legacy'}});
        const series = new BarSeries();
        const plain = new Map();
        for (const i of [3, 1, 2, 0]) {
            const b = bar(i, rnd);
            series.set(b.time, b);
            plain.set(b.time, b);
        }
        tl.barMap.set(1, series);
        tl.barMap.set(2, plain);
        expect(tl.removeFirstBarFromMap(1)).toBe(true);
        expect(tl.removeFirstBarFromMap(2)).toBe(true);
        expect([...series.keys()].sort()).toEqual([...plain.keys()].sort());
        expect(series.firstKey()).toBe(T0 + MINUTE);
        // An irregular series (small keys, where string order is not numeric order) evicts the numeric minimum
        const small = new BarSeries([[10, {time: 10}], [9, {time: 9}], [100, {time: 100}]]);
        tl.barMap.set(3, small);
        expect(tl.removeFirstBarFromMap(3)).toBe(true);
        expect([...small.keys()].sort((a, b) => a - b)).toEqual([10, 100]);
    });
});
