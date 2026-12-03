/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Task T22: the curve, the trend and the decision table, tested on their own with hand-built candles and zones.
// Source tags: image14 (curve), image35, image7, image10 (trend), image5 (decision table). A default that no
// diagram gives is a research default, untested; each test says which it checks.

const candles = require('../src/engine/candles');
const curve = require('../src/engine/curve');
const trend = require('../src/engine/trend');
const matrix = require('../src/engine/matrix');
const {DEFAULT_PARAMS, createParams, assertContextRules} = require('../src/engine/params');
const TradingLogic = require('../src/tradinglogic');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');
const {swings} = require('./fixtures/golden/trend');

const MINUTE = 60 * 1000;

/** A bar with the given body edges and wicks; time is a whole number of minutes. */
function bar(i, open, high, low, close) {
    return {time: 1700000000000 + i * MINUTE, open, high, low, close};
}

/** A two-bar base whose bodies span lo..hi, starting at bar index i. */
function base(i, lo, hi) {
    return [bar(i, lo, hi + 1, lo - 1, hi), bar(i + 1, hi, hi + 1, lo - 1, lo)];
}

const zoneMap = (...zones) => new Map(zones.map((z) => [z[0].time, z]));

describe('placeOnCurve (spec rules)', () => {
    // supply bodies 120-121 (proximal, the lower line, 120); demand bodies 80-90 (proximal, the upper line, 90).
    // The range is 30, so a third is 10: Low is 90 to 100, Equilibrium is 100 to 110, High is 110 to 120.
    const supply = base(10, 120, 121);
    const demand = base(0, 80, 90);
    const at = (price) => curve.placeOnCurve(supply, demand, price).placement;

    test.each([
        ['top third', 115, 'HIGH'],
        ['middle third', 105, 'EQUAL'],
        ['bottom third', 95, 'LOW'],
        ['just above the upper third line', 110.01, 'HIGH'],
        ['exactly on the upper third line (research default: Equilibrium)', 110, 'EQUAL'],
        ['exactly on the lower third line (research default: Equilibrium)', 100, 'EQUAL'],
        ['just below the lower third line', 99.99, 'LOW'],
        ['exactly on the supply proximal line (research default: High)', 120, 'HIGH'],
        ['exactly on the demand proximal line (research default: Low)', 90, 'LOW'],
        ['above the supply proximal line (image14, reasoned)', 140, 'HIGH'],
        ['below the demand proximal line (image14, reasoned)', 60, 'LOW'],
        ['inside the supply zone', 120.5, 'HIGH'],
        ['inside the demand zone', 85, 'LOW']
    ])('price %s (%p) is %s', (name, price, expected) => {
        expect(at(price)).toBe(expected);
    });

    test('reward is the range between the proximal lines; risk is the height of the older zone', () => {
        // The demand (bar 0) is older than the supply (bar 10): its body height is 90 - 80 = 10
        expect(curve.placeOnCurve(supply, demand, 105)).toEqual({placement: 'EQUAL', htfReward: 30, htfRisk: 10});
        // With the supply older, its body height is 1
        const olderSupply = base(0, 120, 121);
        const newerDemand = base(10, 80, 90);
        expect(curve.placeOnCurve(olderSupply, newerDemand, 105).htfRisk).toBe(1);
    });

    test('no zone on one side or both: Unknown, with no reward or risk', () => {
        const unknown = {placement: 'UNKOWN', htfReward: undefined, htfRisk: undefined};
        expect(curve.placeOnCurve(false, demand, 100)).toEqual(unknown);
        expect(curve.placeOnCurve(supply, false, 100)).toEqual(unknown);
        expect(curve.placeOnCurve(false, false, 100)).toEqual(unknown);
    });

    test('zones that overlap or sit the wrong way round (range not positive): Unknown', () => {
        expect(curve.placeOnCurve(base(0, 80, 90), base(10, 120, 121), 100).placement).toBe('UNKOWN');
        expect(curve.placeOnCurve(base(0, 100, 105), base(10, 95, 100), 100).placement).toBe('UNKOWN');
    });

    test('a price or a divisions value that is not a number never throws: Unknown', () => {
        for (const price of [NaN, undefined, null, Infinity, '105']) {
            expect(() => curve.placeOnCurve(supply, demand, price)).not.toThrow();
            expect(curve.placeOnCurve(supply, demand, price).placement).toBe('UNKOWN');
        }
        expect(curve.placeOnCurve(supply, demand, 105, NaN).placement).toBe('UNKOWN');
        expect(curve.placeOnCurve(supply, demand, 105, 0).placement).toBe('UNKOWN');
    });

    test('the number of divisions is a parameter (research default: 3)', () => {
        // 5 parts of 6: Low below 96, High above 114
        expect(curve.placeOnCurve(supply, demand, 95, 5).placement).toBe('LOW');
        expect(curve.placeOnCurve(supply, demand, 105, 5).placement).toBe('EQUAL');
        expect(curve.placeOnCurve(supply, demand, 115, 5).placement).toBe('HIGH');
    });
});

describe('legOutDirection and nearestFreshZones', () => {
    // demand base at bars 2-3, rally out; supply base at bars 7-8, drop out
    const demandBase = base(2, 91, 92);
    const supplyBase = base(7, 121, 122);
    const bars = [
        bar(0, 110, 111, 100, 101), bar(1, 101, 102, 91, 92), ...demandBase,
        bar(4, 92, 102, 91, 101), bar(5, 101, 112, 100, 111), bar(6, 111, 123, 110, 122), ...supplyBase,
        bar(9, 122, 123, 112, 113)
    ];

    test('the first exciting bar after the base gives the direction; none gives null', () => {
        expect(curve.legOutDirection(demandBase, bars)).toBe('up');
        expect(curve.legOutDirection(supplyBase, bars)).toBe('down');
        expect(curve.legOutDirection(supplyBase, bars.slice(0, 9))).toBeNull();
        expect(curve.legOutDirection(demandBase, undefined)).toBeNull();
        // Bars out of order give the same answer
        expect(curve.legOutDirection(demandBase, bars.slice().reverse())).toBe('up');
    });

    test('a zone is typed by its leg-out, not by its position to price', () => {
        const maps = {freshsupply: new Map(), freshdemand: zoneMap(demandBase, supplyBase)};
        // Both zones sit in the engine's demand map (price is above both); the leg-out makes one a supply
        const picked = curve.nearestFreshZones(maps, 130, bars);
        expect(picked.supply).toBe(supplyBase);
        expect(picked.demand).toBe(demandBase);
    });

    test('without bars the engine types stand', () => {
        const maps = {freshsupply: zoneMap(supplyBase), freshdemand: zoneMap(demandBase)};
        const picked = curve.nearestFreshZones(maps, 105);
        expect(picked.supply).toBe(supplyBase);
        expect(picked.demand).toBe(demandBase);
    });

    test('a supply above price comes before a nearer one that price has already moved above', () => {
        const above = base(20, 150, 151);
        const broken = base(30, 110, 111);
        const maps = {freshsupply: zoneMap(above), freshdemand: zoneMap(demandBase)};
        const picked = curve.nearestFreshZones({freshsupply: zoneMap(above, broken), freshdemand: maps.freshdemand},
            120);
        expect(picked.supply).toBe(above);
    });

    test('with equal distance the newer zone wins', () => {
        const older = base(0, 100, 101);
        const newer = base(40, 100, 101);
        const picked = curve.nearestFreshZones({freshsupply: zoneMap(older, newer), freshdemand: new Map()}, 90);
        expect(picked.supply).toBe(newer);
    });

    test('empty or missing maps give false on both sides', () => {
        expect(curve.nearestFreshZones({freshsupply: new Map(), freshdemand: new Map()}, 100))
            .toEqual({supply: false, demand: false});
        expect(curve.nearestFreshZones({}, 100)).toEqual({supply: false, demand: false});
    });
});

describe('determine (curve) by contextRules', () => {
    test('a missing zone map is Unknown under spec and Equal under legacy', () => {
        expect(curve.determine(undefined, 100, {contextRules: 'spec'}).placement).toBe('UNKOWN');
        expect(curve.determine(undefined, 100, {contextRules: 'legacy'}).placement).toBe('EQUAL');
    });

    test('the default parameters are the spec rules', () => {
        const maps = {supply: new Map(), demand: new Map(), freshsupply: new Map(), freshdemand: new Map()};
        expect(curve.determine(maps, 100).placement).toBe('UNKOWN');
    });
});

describe('the Average True Range helper', () => {
    const series = [bar(0, 9, 10, 8, 9), bar(1, 11.5, 12, 11, 11.5), bar(2, 11, 12, 10, 11)];

    test('true range uses the previous close; the first bar has only its range', () => {
        expect(candles.getTrueRange(series[0])).toBe(2);
        // range 1, |12 - 9| = 3, |11 - 9| = 2
        expect(candles.getTrueRange(series[1], 9)).toBe(3);
    });

    test('ATR is the simple mean of the last `period` true ranges', () => {
        // true ranges 2, 3, then bar 2: range 2, |12 - 11.5| = 0.5, |10 - 11.5| = 1.5, so 2
        expect(candles.getAtr(series, 3)).toBeCloseTo((2 + 3 + 2) / 3, 12);
        expect(candles.getAtr(series, 2)).toBeCloseTo((3 + 2) / 2, 12);
        expect(candles.getAtr(series, 1)).toBe(2);
    });

    test('fewer bars than the period average what there is; no bars is 0', () => {
        expect(candles.getAtr(series, 14)).toBeCloseTo(7 / 3, 12);
        expect(candles.getAtr([], 14)).toBe(0);
        expect(candles.getAtr(undefined, 14)).toBe(0);
        expect(candles.getAtr(series, 0)).toBe(0);
    });

    test('the smoothing method is explicit; only simple is supported', () => {
        expect(candles.getAtr(series, 3, 'simple')).toBeCloseTo(7 / 3, 12);
        expect(() => candles.getAtr(series, 3, 'wilder')).toThrow(RangeError);
    });

    test('the defaults are period 14 and simple', () => {
        expect([DEFAULT_PARAMS.atrPeriod, DEFAULT_PARAMS.atrSmoothing]).toEqual([14, 'simple']);
        expect(candles.getAtr(series)).toBe(candles.getAtr(series, 14, 'simple'));
        expect(candles.getTrueRange(series[1], null)).toBe(1);
    });
});

describe('pivots (image7: 2 pivot highs and 2 pivot lows)', () => {
    const highs = (values) => values.map((h, i) => bar(i, h - 1, h, h - 2, h - 1));
    const lows = (values) => values.map((l, i) => bar(i, l + 1, l + 2, l, l + 1));

    test('a pivot high has `len` lower bars on each side', () => {
        expect(trend.getPivots(highs([1, 2, 5, 2, 1, 2, 6, 3, 2]), 2, 2, 'high')).toEqual([5, 6]);
    });

    test('a flat top is one pivot: the first bar of the plateau', () => {
        expect(trend.getPivots(highs([1, 2, 5, 5, 2, 1]), 2, 2, 'high')).toEqual([5]);
    });

    test('the swing in progress is not counted: the last `len` bars cannot be pivots', () => {
        expect(trend.getPivots(highs([1, 2, 5, 2, 1, 2, 6]), 2, 2, 'high')).toEqual([5]);
    });

    test('a pivot low is the mirror', () => {
        expect(trend.getPivots(lows([9, 8, 3, 8, 9, 8, 4, 8, 9]), 2, 2, 'low')).toEqual([3, 4]);
    });

    test('only the last `count` pivots, oldest first', () => {
        expect(trend.getPivots(highs([1, 2, 5, 2, 1, 2, 6, 2, 1, 2, 7, 2, 1]), 2, 2, 'high')).toEqual([6, 7]);
    });

    test('too few bars give no pivot, and bad input never throws', () => {
        expect(trend.getPivots(highs([1, 2, 3]), 2, 2, 'high')).toEqual([]);
        expect(trend.getPivots([], 2, 2, 'high')).toEqual([]);
    });
});

describe('determineTrendSpec', () => {
    // swings([L1, L2], [H1, H2]) gives rows of range 4 whose ATR(14) is 4, so the tolerance is 0.25 x 4 = 1.0
    const rows = (lows, highs) => swings(lows, highs).map((m) => bar(0, m, m + 2, m - 2, m)).map((b, i) =>
        Object.assign(b, {time: 1700000000000 + i * MINUTE}));
    const trendOf = (lows, highs, params) => trend.determineTrendSpec(rows(lows, highs), params).trend;

    test.each([
        ['higher lows and higher highs (image35)', [4, 6], [16, 18], 'UP'],
        ['higher lows, equal highs: higher highs are optional (image35)', [4, 6], [16, 16], 'UP'],
        ['lower highs and lower lows (image35)', [6, 4], [18, 16], 'DOWN'],
        ['lower highs, equal lows: lower lows are optional (image35)', [4, 4], [18, 16], 'DOWN'],
        ['equal highs and equal lows (image35)', [4, 4], [16, 16], 'SIDEWAYS'],
        ['higher lows with lower highs: a mix (research default: Sideways)', [4, 6], [16, 14], 'SIDEWAYS'],
        ['lower lows with higher highs: a mix (research default: Sideways)', [6, 4], [16, 18], 'SIDEWAYS'],
        ['higher highs with equal lows (research default: Sideways)', [4, 4], [16, 18], 'SIDEWAYS'],
        ['lower lows with equal highs (research default: Sideways)', [6, 4], [16, 16], 'SIDEWAYS']
    ])('%s', (name, lows, highs, expected) => {
        expect(trendOf(lows, highs)).toBe(expected);
    });

    test('the tolerance is 0.25 x ATR(14) = 1.0 here: exactly on it is equal, just beyond it is a move', () => {
        expect(trendOf([4, 5], [16, 16])).toBe('SIDEWAYS');
        expect(trendOf([4, 5.01], [16, 16])).toBe('UP');
        expect(trendOf([5, 4], [17, 16])).toBe('SIDEWAYS');
        expect(trendOf([5, 3.99], [17, 15.99])).toBe('DOWN');
    });

    test('highs falling inside the tolerance do not stop an uptrend; beyond it they make it Sideways', () => {
        expect(trendOf([4, 6], [16, 15.5])).toBe('UP');
        expect(trendOf([4, 6], [16, 14.99])).toBe('SIDEWAYS');
    });

    test('equalToleranceAtr is a parameter (research default 0.25)', () => {
        expect(trendOf([4, 4.5], [16, 16])).toBe('SIDEWAYS');
        expect(trendOf([4, 4.5], [16, 16], createParams({equalToleranceAtr: 0}))).toBe('UP');
        expect(trendOf([4, 6], [16, 16], createParams({equalToleranceAtr: 1}))).toBe('SIDEWAYS');
    });

    test('flags say which side moved beyond the tolerance', () => {
        const found = trend.determineTrendSpec(rows([4, 6], [16, 18]));
        expect([found.HL, found.HH, found.LL, found.LH]).toEqual([true, true, false, false]);
    });

    test('the swing in progress is ignored', () => {
        const extended = swings([4, 6], [16, 18]).concat([10, 8, 6]).map((m, i) =>
            ({time: 1700000000000 + i * MINUTE, open: m, high: m + 2, low: m - 2, close: m}));
        expect(trend.determineTrendSpec(extended).trend).toBe('UP');
    });

    test('pivotLen is a parameter: 3 bars each side needs longer swings than these', () => {
        expect(trendOf([4, 6], [16, 18], createParams({pivotLen: 3}))).toBe('UNKOWN');
    });

    test('fewer than 2 pivot highs or 2 pivot lows is Unknown', () => {
        const oneSwing = swings([4, 6], [16, 18]).slice(0, 8).map((m, i) =>
            ({time: 1700000000000 + i * MINUTE, open: m, high: m + 2, low: m - 2, close: m}));
        expect(trend.determineTrendSpec(oneSwing).trend).toBe('UNKOWN');
    });

    test('no bars, bad input and an undetermined ATR never throw', () => {
        for (const input of [[], undefined, null, 'x', [{}], [bar(0, 1, 2, 0, 1)]]) {
            expect(() => trend.determineTrendSpec(input)).not.toThrow();
            expect(trend.determineTrendSpec(input).trend).toBe('UNKOWN');
        }
        const withNaN = rows([4, 6], [16, 18]).map((b) => Object.assign({}, b, {close: NaN}));
        expect(() => trend.determineTrendSpec(withNaN)).not.toThrow();
    });

    test('determine picks the rules by contextRules; legacy keeps null for too few pivots', () => {
        const few = [bar(0, 1, 2, 0, 1)];
        expect(trend.determine(few, {contextRules: 'spec'}).trend).toBe('UNKOWN');
        expect(trend.determine(few, {contextRules: 'legacy', pivotCount: 2}, 2).trend).toBeNull();
        expect(trend.determine(few).trend).toBe('UNKOWN');
    });

    test('the spec rules never name a Strong trend', () => {
        for (const [lows, highs] of [[[4, 6], [16, 18]], [[6, 4], [18, 16]]]) {
            expect(['STRONGUP', 'STRONGDOWN']).not.toContain(trendOf(lows, highs));
        }
    });
});

describe('the decision table (image5)', () => {
    // Image5 as printed, row by row. Columns: Supply Down, Supply Sideways, Supply Up, Demand Down,
    // Demand Sideways, Demand Up. Written out here a second time so a typo in the module cannot hide.
    const IMAGE5 = {
        HIGH: ['Sell', 'Sell', 'Sell', 'Wait', 'Wait', 'Wait'],
        EQUAL: ['Sell', 'Sell', 'Wait', 'Wait', 'Buy', 'Buy'],
        LOW: ['Wait', 'Wait', 'Wait', 'Buy', 'Buy', 'Buy']
    };
    const COLUMNS = [['supply', 'DOWN'], ['supply', 'SIDEWAYS'], ['supply', 'UP'],
        ['demand', 'DOWN'], ['demand', 'SIDEWAYS'], ['demand', 'UP']];
    const cells = [];
    for (const [curveKey, row] of Object.entries(IMAGE5)) {
        row.forEach((action, i) => cells.push([curveKey, COLUMNS[i][0], COLUMNS[i][1], action]));
    }

    test('the data table has exactly the 18 cells of image5', () => {
        expect(matrix.DECISION_TABLE).toHaveLength(18);
        expect(cells).toHaveLength(18);
        const keys = new Set(matrix.DECISION_TABLE.map((c) => `${c.curve}|${c.zone}|${c.trend}`));
        expect(keys.size).toBe(18);
    });

    test.each(cells)('curve %s, %s zone, trend %s: %s', (curveKey, zone, trendKey, action) => {
        const cell = matrix.DECISION_TABLE.find((c) => c.curve === curveKey && c.zone === zone &&
            c.trend === trendKey);
        expect(cell.action).toBe(action);
        // lookup lists this zone (on the LTF) exactly when the cell is Buy or Sell
        const listed = matrix.lookup(curveKey, trendKey).filter((c) => c.zone === zone);
        if (action === 'Wait') {
            expect(listed).toEqual([]);
        } else {
            expect(listed).toEqual([{zone: zone, timeframe: 'LTF'}]);
            expect(action).toBe(zone === 'supply' ? 'Sell' : 'Buy');
        }
    });

    test('every zone the table lists is on the LTF, for every curve and trend key', () => {
        for (const c of ['HIGH', 'EQUAL', 'LOW']) {
            for (const t of ['UP', 'STRONGUP', 'SIDEWAYS', 'DOWN', 'STRONGDOWN']) {
                for (const cell of matrix.lookup(c, t)) {
                    expect(cell.timeframe).toBe('LTF');
                }
            }
        }
    });

    test('the table and its cells are frozen', () => {
        expect(Object.isFrozen(matrix.DECISION_TABLE)).toBe(true);
        expect(Object.isFrozen(matrix.DECISION_TABLE[0])).toBe(true);
        expect(Object.isFrozen(matrix.lookup('HIGH', 'UP'))).toBe(true);
    });

    test('an undetermined curve or trend is Wait, never an error', () => {
        for (const bad of ['UNKOWN', 'UNKNOWN', undefined, null, '', 'toString', '__proto__', 'constructor', 7, {}]) {
            expect(matrix.lookup(bad, 'UP')).toEqual([]);
            expect(matrix.lookup('HIGH', bad)).toEqual([]);
            expect(matrix.lookup(bad, bad)).toEqual([]);
        }
    });

    test('property: no combination of curve and trend inputs throws, and every answer is a list', () => {
        const inputs = ['HIGH', 'EQUAL', 'LOW', 'UP', 'STRONGUP', 'SIDEWAYS', 'DOWN', 'STRONGDOWN', 'UNKOWN',
            'UNKNOWN', 'hasOwnProperty', '__proto__', '', ' ', 'high', undefined, null, NaN, 0, 1, true, {}, [],
            () => 1];
        for (const curveKey of inputs) {
            for (const trendKey of inputs) {
                for (const rules of ['spec', 'legacy', undefined, 'other']) {
                    expect(() => matrix.lookupFor(curveKey, trendKey, rules)).not.toThrow();
                    const result = matrix.lookupFor(curveKey, trendKey, rules);
                    expect(Array.isArray(result)).toBe(true);
                    for (const cell of result) {
                        expect(['supply', 'demand']).toContain(cell.zone);
                        expect(['LTF', 'ITF']).toContain(cell.timeframe);
                    }
                }
            }
        }
    });

    test('legacy keeps the two ITF cells and the rest of the old table', () => {
        expect(matrix.lookupLegacy('HIGH', 'UP')).toEqual([{zone: 'supply', timeframe: 'ITF'}]);
        expect(matrix.lookupLegacy('HIGH', 'STRONGUP')).toEqual([{zone: 'supply', timeframe: 'ITF'}]);
        expect(matrix.lookupLegacy('LOW', 'DOWN')).toEqual([{zone: 'demand', timeframe: 'ITF'}]);
        expect(matrix.lookupLegacy('LOW', 'STRONGDOWN')).toEqual([{zone: 'demand', timeframe: 'ITF'}]);
        // Every other legacy cell equals the spec cell
        for (const c of ['HIGH', 'EQUAL', 'LOW']) {
            for (const t of ['UP', 'STRONGUP', 'SIDEWAYS', 'DOWN', 'STRONGDOWN']) {
                const differs = (c === 'HIGH' && (t === 'UP' || t === 'STRONGUP')) ||
                    (c === 'LOW' && (t === 'DOWN' || t === 'STRONGDOWN'));
                if (!differs) {
                    expect(matrix.lookupLegacy(c, t)).toEqual(matrix.lookup(c, t));
                }
            }
        }
    });

    test('lookupFor follows contextRules and defaults to spec', () => {
        expect(matrix.lookupFor('HIGH', 'UP')).toEqual(matrix.lookup('HIGH', 'UP'));
        expect(matrix.lookupFor('HIGH', 'UP', 'legacy')).toEqual(matrix.lookupLegacy('HIGH', 'UP'));
    });
});

describe('determineTrades never throws, for any curve and trend the engine can hold', () => {
    function logicWith(curveKey, trendKey) {
        const tl = new TradingLogic(new FakeDataConnector(), false);
        tl.zoneMap.set(tl.LTF, tl.getZoneTypes());
        tl.zoneMap.set(tl.ITF, tl.getZoneTypes());
        tl.curve = curveKey === 'custom' ? {text: 'custom'} : tl.curvePlacements[curveKey];
        tl.trend = trendKey === 'custom' ? {text: 'custom'} : tl.trends[trendKey];
        return tl;
    }

    test('property: every curve placement x every trend, plus values outside the tables', () => {
        const curves = ['HIGH', 'EQUAL', 'LOW', 'UNKOWN', 'custom'];
        const trends = ['UP', 'STRONGUP', 'DOWN', 'STRONGDOWN', 'SIDEWAYS', 'UNKOWN', 'custom'];
        for (const c of curves) {
            for (const t of trends) {
                const tl = logicWith(c, t);
                expect(() => tl.determineTrades()).not.toThrow();
                expect(tl.getQueuedOrders().size).toBe(0);
            }
        }
    });
});

describe('contextRules', () => {
    test('the default is spec, and the new parameters have their research defaults', () => {
        expect(DEFAULT_PARAMS.contextRules).toBe('spec');
        expect(createParams().contextRules).toBe('spec');
        expect([DEFAULT_PARAMS.pivotLen, DEFAULT_PARAMS.equalToleranceAtr]).toEqual([2, 0.25]);
    });

    test('assertContextRules accepts spec anywhere, legacy only in a backtest, and nothing else', () => {
        expect(() => assertContextRules({contextRules: 'spec'}, false)).not.toThrow();
        expect(() => assertContextRules({contextRules: 'legacy'}, true)).not.toThrow();
        expect(() => assertContextRules({contextRules: 'legacy'}, false)).toThrow(/backtest/);
        expect(() => assertContextRules({contextRules: 'other'}, true)).toThrow(/contextRules/);
        expect(() => assertContextRules({}, true)).toThrow(/contextRules/);
    });

    test('TradingLogic refuses legacy unless it is told it is a backtest', () => {
        const legacy = {params: {contextRules: 'legacy'}};
        expect(() => new TradingLogic(new FakeDataConnector(), false, legacy)).toThrow(/backtest/);
        expect(() => new TradingLogic(new FakeDataConnector(), false, Object.assign({backtest: 'yes'}, legacy)))
            .toThrow(/backtest/);
        const tl = new TradingLogic(new FakeDataConnector(), false, Object.assign({backtest: true}, legacy));
        expect(tl.params.contextRules).toBe('legacy');
        expect(() => new TradingLogic(new FakeDataConnector(), false, {params: {contextRules: 'x'}}))
            .toThrow(/contextRules/);
    });
});
