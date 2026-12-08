/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Issue #514: the reads that copied every bar held on each new bar (the closed bars of getExitMarket, the ITF bars of
 * determineTrend) now read only the newest bars. Each faster read must give exactly what the old read gives, on the
 * same bars, through every path: a regular BarSeries, a plain Map, an empty map, a whole and a fractional ATR period.
 */

const {BarSeries} = require('../src/engine/barseries');
const trend = require('../src/engine/trend');
const curve = require('../src/engine/curve');
const candles = require('../src/engine/candles');
const tlUtils = require('../src/utils');
const {mulberry32} = require('./fixtures/replay-synthetic');
const {makeLogic, useFixedClock, ITF, LTF} = require('./fixtures/harness');
const {NOW} = require('./fixtures/candles');

const MINUTE = 60 * 1000;

/** `n` random bars of `minutes` each, the newest opening `newestAgo` bars before NOW, oldest first. */
function randomBars(n, rnd, minutes = 1, newestAgo = 0) {
    const out = [];
    let price = 1000;
    for (let i = 0; i < n; i++) {
        const open = price;
        price += Math.round((rnd() - 0.5) * 20);
        const close = price;
        out.push({time: NOW - (n - 1 - i + newestAgo) * minutes * MINUTE, open, close,
            high: Math.max(open, close) + Math.floor(rnd() * 5), low: Math.min(open, close) - Math.floor(rnd() * 5)});
    }
    return out;
}

const seriesOf = (bars) => new BarSeries(bars.map((b) => [b.time, b]));
const plainOf = (bars) => new Map(bars.map((b) => [b.time, b]));

describe('BarSeries.lastWhere and afterWhere (issue #514)', () => {
    const rnd = mulberry32(514);
    const bars = randomBars(60, rnd);
    const series = seriesOf(bars);
    const keepOdd = (b) => (b.time / MINUTE) % 2 === 1;
    const upTo = (now) => series.rangeValues(-Infinity, now, now);

    test.each([0, 1, 5, 30, 59, 60, 100])('lastWhere of %i bars equals the tail of the filtered range', (count) => {
        for (const now of [NOW, NOW - 10 * MINUTE, NOW - 10 * MINUTE + 1, bars[0].time, bars[0].time - 1]) {
            for (const keep of [() => true, keepOdd]) {
                const expected = (now < bars[0].time ? [] : upTo(now)).filter(keep);
                expect(series.lastWhere(now, count, keep)).toEqual(count === 0 ? [] : expected.slice(-count));
            }
        }
    });

    test('afterWhere equals the filtered range after the time given', () => {
        for (const now of [NOW, NOW - 7 * MINUTE, bars[0].time - 1]) {
            for (const after of [-Infinity, bars[0].time - 1, bars[0].time, bars[20].time + 1, NOW, NOW + MINUTE]) {
                for (const keep of [() => true, keepOdd]) {
                    const expected = (now < bars[0].time ? [] : upTo(now)).filter((b) => b.time > after && keep(b));
                    expect(series.afterWhere(after, now, keep)).toEqual(expected);
                }
            }
        }
    });
});

describe('BarSeries.firstAfter and the curve\'s leg-out reader (issue #514)', () => {
    const rnd = mulberry32(77);
    const bars = randomBars(80, rnd);
    const series = seriesOf(bars);
    const keepOdd = (b) => (b.time / MINUTE) % 2 === 1;

    test('firstAfter is the first entry of afterWhere, or null', () => {
        for (const now of [NOW, NOW - 9 * MINUTE, bars[0].time - 1]) {
            for (const after of [-Infinity, bars[0].time, bars[40].time + 1, NOW]) {
                for (const keep of [() => true, keepOdd, () => false]) {
                    const all = series.afterWhere(after, now, keep);
                    expect(series.firstAfter(after, now, keep)).toBe(all.length ? all[0] : null);
                }
            }
        }
    });

    test('legOutDirection reads the same leg-out from the reader as from the bars, in any order', () => {
        const shuffled = bars.slice().reverse();
        const reader = (after, test) => series.firstAfter(after, NOW, test);
        for (let i = 0; i < bars.length; i++) {
            const zone = [bars[i]];
            for (const fraction of [0.1, 0.5, 0.9, 1.1]) {
                expect(curve.legOutDirection(zone, reader, fraction)).toBe(curve.legOutDirection(zone, shuffled,
                    fraction));
            }
        }
    });
});

describe('trend.determineSpecFromTail (issue #514)', () => {
    const P = {pivotLen: 2, equalToleranceAtr: 0.25, atrPeriod: 14, atrSmoothing: 'simple'};

    test('gives determineTrendSpec of every bar for every prefix of a random series and every first length', () => {
        const rnd = mulberry32(42);
        const bars = randomBars(400, rnd);
        for (let n = 0; n <= bars.length; n += 7) {
            const all = bars.slice(0, n);
            const expected = trend.determineTrendSpec(all, P);
            for (const first of [1, 3, 16, 64, 256]) {
                expect(trend.determineSpecFromTail((count) => all.slice(-count), P, first)).toEqual(expected);
            }
            expect(trend.determineSpecFromTail((count) => all.slice(-count), P)).toEqual(expected);
        }
    });

    test('a series with no pivot of one side reads every bar and names the trend Unknown', () => {
        // Rising highs and lows: no pivot high anywhere
        const bars = Array.from({length: 300}, (_, i) => ({time: NOW + i * MINUTE, open: i, close: i + 1,
            high: i + 2, low: i}));
        const asked = [];
        const found = trend.determineSpecFromTail((count) => {
            asked.push(count);
            return bars.slice(-count);
        }, P, 4);
        expect(found).toEqual(trend.determineTrendSpec(bars, P));
        expect(found.trend).toBe(trend.TREND.UNKNOWN);
        expect(asked).toEqual([4, 16, 64, 256, 1024]);
    });

    test('pivots found in fewer bars than the ATR reads: the suffix grows until it holds the ATR too', () => {
        const rnd = mulberry32(7);
        const bars = randomBars(200, rnd);
        const params = Object.assign({}, P, {atrPeriod: 100});
        const asked = [];
        const found = trend.determineSpecFromTail((count) => {
            asked.push(count);
            return bars.slice(-count);
        }, params, 8);
        expect(found).toEqual(trend.determineTrendSpec(bars, params));
        expect(asked[asked.length - 1]).toBeGreaterThan(100);
    });

    test('a fractional ATR period or a pivot length under 1 reads as determineTrendSpec does', () => {
        const rnd = mulberry32(9);
        const bars = randomBars(120, rnd);
        for (const params of [Object.assign({}, P, {atrPeriod: 14.5}), Object.assign({}, P, {pivotLen: 0})]) {
            let expected;
            try {
                expected = trend.determineTrendSpec(bars, params);
            } catch (error) {
                expected = error;
            }
            let actual;
            try {
                actual = trend.determineSpecFromTail((count) => bars.slice(-count), params, 4);
            } catch (error) {
                actual = error;
            }
            expect(actual).toEqual(expected);
        }
    });
});

describe('TradingLogic closed-bar reads and the trend (issue #514)', () => {
    beforeEach(useFixedClock);
    afterEach(() => jest.useRealTimers());

    /** The old reads, on getClosedBars. */
    function oldReads(tl, tf, after) {
        const closed = tl.getClosedBars(tf);
        return {tail: closed.slice(-15), after: closed.filter((b) => b.time > after),
            atr: candles.getAtr(closed, tl.params.atrPeriod, tl.params.atrSmoothing)};
    }

    function newReads(tl, tf, after) {
        return {tail: tl.getClosedBarsTail(tf, 15), after: tl.getClosedBarsAfter(tf, after),
            atr: tl.getClosedAtr(tf)};
    }

    test.each([['a BarSeries', seriesOf], ['a plain Map', plainOf]])('on %s: the same tail, bars after and ATR',
        (name, mapOf) => {
            const rnd = mulberry32(3);
            // ITF bars of 5 minutes, the newest still forming (it opened 2 minutes ago)
            const bars = randomBars(80, rnd, ITF, 0).map((b) => Object.assign({}, b, {time: b.time - 2 * MINUTE}));
            const {tl} = makeLogic({logic: {scoreMode: 'ota'}});
            tl.barMap.set(ITF, mapOf(bars));
            expect(tlUtils.getBarCloseTime(ITF, bars[bars.length - 1].time)).toBeGreaterThan(NOW);
            for (const after of [-Infinity, bars[10].time, bars[78].time, NOW]) {
                expect(newReads(tl, ITF, after)).toEqual(oldReads(tl, ITF, after));
            }
            // A fractional period reads every closed bar, as before (where getAtr itself fails on it)
            tl.params.atrPeriod = 14.5;
            expect(() => candles.getAtr(tl.getClosedBars(ITF), 14.5, tl.params.atrSmoothing)).toThrow(TypeError);
            expect(() => tl.getClosedAtr(ITF)).toThrow(TypeError);
        });

    test('an empty map: no bars and an ATR of 0, as before', () => {
        const {tl} = makeLogic({logic: {scoreMode: 'ota'}});
        tl.barMap.set(LTF, new BarSeries());
        expect(newReads(tl, LTF, 0)).toEqual(oldReads(tl, LTF, 0));
        expect(tl.getClosedAtr(LTF)).toBe(0);
    });

    test('determineCurve under `ota` places price as from every HTF bar of a plain Map', () => {
        const {HTF} = require('./fixtures/harness');
        const rnd = mulberry32(21);
        const bars = randomBars(300, rnd, HTF);
        const zoneOf = (i) => Object.assign([bars[i], bars[i + 1]], {zoneType: 'supply'});
        const maps = () => ({supply: new Map(), demand: new Map(),
            freshsupply: new Map([[bars[40].time, zoneOf(40)], [bars[150].time, zoneOf(150)]]),
            freshdemand: new Map([[bars[100].time, zoneOf(100)], [bars[290].time, zoneOf(290)]])});
        for (const price of [900, 1000, 1100]) {
            const fast = makeLogic({logic: {scoreMode: 'ota'}, price}).tl;
            fast.barMap.set(HTF, seriesOf(bars));
            fast.zoneMap.set(HTF, maps());
            const slow = makeLogic({logic: {scoreMode: 'ota'}, price}).tl;
            slow.barMap.set(HTF, plainOf(bars));
            slow.zoneMap.set(HTF, maps());
            fast.determineCurve();
            slow.determineCurve();
            expect(fast.curve).toEqual(slow.curve);
            expect([fast.htfReward, fast.htfRisk]).toEqual([slow.htfReward, slow.htfRisk]);
        }
    });

    test('determineTrend under `ota` names the same trend from a BarSeries as from every bar of a plain Map', () => {
        const rnd = mulberry32(11);
        for (let k = 0; k < 20; k++) {
            const bars = randomBars(40 + Math.floor(rnd() * 600), rnd, ITF);
            const fast = makeLogic({logic: {scoreMode: 'ota'}}).tl;
            fast.barMap.set(ITF, seriesOf(bars));
            const slow = makeLogic({logic: {scoreMode: 'ota'}}).tl;
            slow.barMap.set(ITF, plainOf(bars));
            fast.determineTrend();
            slow.determineTrend();
            expect(fast.getTrend()).toBe(slow.getTrend());
            expect(fast.trend).toEqual(slow.trend);
        }
    });
});

describe('SimBroker active-order index (issue #514)', () => {
    const SimBroker = require('../src/backtest/simbroker');
    const I = 'BTC-PERPETUAL';
    const T0 = 1700000000000;
    const activeByScan = (b) => [...b._orders.values()].filter((o) => b._isActive(o));

    test('holds exactly the open and untriggered orders, in placement order, through random trading', async () => {
        const rnd = mulberry32(514);
        const b = new SimBroker({depositBTC: 1});
        let price = 10000;
        let placed = 0;
        for (let i = 0; i < 400; i++) {
            const open = price;
            price += Math.round((rnd() - 0.5) * 40) * 2.5;
            b.process({time: T0 + i * MINUTE, open, close: price, high: Math.max(open, price) + 5,
                low: Math.min(open, price) - 5});
            await b.flushUpdates();
            const r = rnd();
            const near = Math.round((price + (rnd() - 0.5) * 100) / 2.5) * 2.5;
            const uid = `u${placed++}`;
            if (r < 0.3) {
                await b.placeOrder(I, rnd() < 0.5 ? 'buy_limit' : 'sell_limit', 10, near, `${uid}|entry`);
            } else if (r < 0.45) {
                await b.placeOrder(I, rnd() < 0.5 ? 'buy_stop_market' : 'sell_stop_market', 10, near,
                    `${uid}|stop`);
            } else if (r < 0.55) {
                await b.placeOrder(I, rnd() < 0.5 ? 'buy_market' : 'sell_market', 10, 0, `${uid}|entry`);
            } else if (r < 0.65) {
                await b.placeOrder(I, rnd() < 0.5 ? 'buy_limit' : 'sell_limit', 10, near, `${uid}|target`);
            } else if (r < 0.8 && placed > 3) {
                await b.cancelByLabel(`u${Math.floor(rnd() * placed)}|entry`);
            }
            await b.flushUpdates();
            expect([...b._active.values()]).toEqual(activeByScan(b));
        }
        expect(b._orders.size).toBeGreaterThan(b._active.size);
        expect([...b._orders.values()].some((o) => o.order_state === 'filled')).toBe(true);
        expect([...b._orders.values()].some((o) => o.order_state === 'cancelled')).toBe(true);
    });
});
