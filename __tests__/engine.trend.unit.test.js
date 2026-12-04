/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Task E06f-a (issue #262): the trend rules that engine.context.unit.test.js leaves unpinned, found by mutation
// testing (docs/eval-mutation.md). Four groups: the pivot reading, the spec trend at its edges, the legacy trend
// (before T22, only the backtest comparison runs it) and the oldest bar the spec trend can read next
// (`specRetainFromIndex`, issue #134). Hand-built bars, no engine.
// What comes from a diagram: image35, image7 and image10 give the trend from 2 pivot highs and 2 pivot lows, as
// higher or lower lows and highs. Everything else is a research default of src/engine/trend.js (see its header and
// wiki/StrategyRulesFromDiagrams.md, which lists them as open questions), pinned so a change is deliberate: the pivot
// width of 2, a flat top being one pivot, the tolerance of 0.25 x ATR and a move of exactly the tolerance being
// equal, the Sideways mixes, and the fallback for a tolerance that cannot be read.

const trend = require('../src/engine/trend');
const {createParams} = require('../src/engine/params');
const {swings} = require('./fixtures/golden/trend');

const MINUTE = 60 * 1000;

/** A bar with the given high and low; time is a whole number of minutes. */
function bar(i, high, low) {
    const mid = (high + low) / 2;
    return {time: 1700000000000 + i * MINUTE, open: mid, high, low, close: mid};
}

/** Bars from [high, low] pairs, oldest first. */
const fromPairs = (pairs) => pairs.map(([high, low], i) => bar(i, high, low));

/** Rows of range 4 whose ATR(14) is 4 (so the spec tolerance is 1.0), from four pivots: see the golden fixture. */
const rows = (lows, highs) => swings(lows, highs).map((m, i) => bar(i, m + 2, m - 2));

describe('getPivots: the bars on each side of a pivot', () => {
    const highs = (values) => values.map((h, i) => bar(i, h, h - 2));
    const lows = (values) => values.map((l, i) => bar(i, l + 2, l));

    test('a pivot high needs every one of the `len` bars on its left strictly lower, not just the nearest', () => {
        // the bar at index 2 (high 5) has a lower neighbour on each side, but the bar 2 to its left is higher
        expect(trend.getPivots(highs([6, 1, 5, 2, 1, 0, 0]), 2, 2, 'high')).toEqual([]);
        // the same shape with the far-left bar lower is a pivot
        expect(trend.getPivots(highs([4, 1, 5, 2, 1, 0, 0]), 2, 2, 'high')).toEqual([5]);
    });

    test('a pivot high needs every one of the `len` bars on its right not higher, not just the nearest', () => {
        // the bar 2 to the right of the 5 is higher (6); the bars after it are too new to be pivots
        expect(trend.getPivots(highs([0, 1, 5, 2, 6, 7, 7]), 2, 2, 'high')).toEqual([]);
        expect(trend.getPivots(highs([0, 1, 5, 2, 5, 0, 0]), 2, 2, 'high')).toEqual([5]);
    });

    test('a pivot low needs every one of the `len` bars on its left strictly higher, not just the nearest', () => {
        expect(trend.getPivots(lows([4, 9, 5, 8, 9, 10, 10]), 2, 2, 'low')).toEqual([]);
        expect(trend.getPivots(lows([6, 9, 5, 8, 9, 10, 10]), 2, 2, 'low')).toEqual([5]);
    });

    test('a pivot low needs every one of the `len` bars on its right not lower, not just the nearest', () => {
        expect(trend.getPivots(lows([10, 9, 5, 8, 4, 3, 3]), 2, 2, 'low')).toEqual([]);
        expect(trend.getPivots(lows([10, 9, 5, 8, 5, 10, 10]), 2, 2, 'low')).toEqual([5]);
    });

    test('a flat bottom is one pivot, its first bar: a bar level with its left neighbour is not a pivot low', () => {
        expect(trend.getPivots(lows([9, 8, 3, 3, 8, 9]), 2, 2, 'low')).toEqual([3]);
        // the second bar of the plateau is level with the bar on its left, so it is not a pivot low
        expect(trend.getPivots(lows([9, 8, 3, 3, 8, 9, 9]), 1, 5, 'low')).toEqual([3]);
    });

    test('the pivot length is the number of bars on each side', () => {
        // the 3 is a pivot of 1 bar each side, the 5 of 2, and the final 6 is higher than the 5 three bars on
        const series = highs([1, 3, 2, 5, 2, 1, 6]);
        expect(trend.getPivots(series, 1, 5, 'high')).toEqual([3, 5]);
        expect(trend.getPivots(series, 2, 5, 'high')).toEqual([5]);
        expect(trend.getPivots(series, 3, 5, 'high')).toEqual([]);
    });
});

describe('determineTrendSpec: edges of the rule', () => {
    const trendOf = (lows, highs, params) => trend.determineTrendSpec(rows(lows, highs), params);
    const flags = (found) => [found.HL, found.HH, found.LL, found.LH];

    test('the flags of every kind of move: higher or lower lows, higher or lower highs', () => {
        // tolerance 1.0
        expect(flags(trendOf([4, 6], [16, 18]))).toEqual([true, true, false, false]);
        expect(flags(trendOf([6, 4], [18, 16]))).toEqual([false, false, true, true]);
        expect(flags(trendOf([4, 6], [18, 16]))).toEqual([true, false, false, true]);
        expect(flags(trendOf([6, 4], [16, 18]))).toEqual([false, true, true, false]);
        expect(flags(trendOf([4, 4], [16, 16]))).toEqual([false, false, false, false]);
    });

    test('a move of exactly the tolerance is not a move, on either side and in either direction', () => {
        expect(flags(trendOf([4, 5], [16, 17]))).toEqual([false, false, false, false]);
        expect(flags(trendOf([5, 4], [17, 16]))).toEqual([false, false, false, false]);
        expect(flags(trendOf([4, 5.01], [16, 17.01]))).toEqual([true, true, false, false]);
        expect(flags(trendOf([5.01, 4], [17.01, 16]))).toEqual([false, false, true, true]);
    });

    test('a level high with a rising low is Up, and a level low with a falling high is Down, not Strong', () => {
        expect(trendOf([4, 6], [16, 16]).trend).toBe('UP');
        expect(trendOf([4, 4], [18, 16]).trend).toBe('DOWN');
    });

    test('too few pivot highs is Unknown even when there are two pivot lows, and the other way round', () => {
        // lows keep falling, so no bar is a pivot low; every third high spikes, so there are pivot highs
        const noLows = fromPairs(Array.from({length: 18},
            (_, i) => [100 - 3 * i + (i % 3 === 0 ? 20 : 2), 100 - 3 * i]));
        expect(trend.getPivots(noLows, 2, 2, 'low')).toEqual([]);
        expect(trend.getPivots(noLows, 2, 2, 'high').length).toBe(2);
        expect(trend.determineTrendSpec(noLows).trend).toBe('UNKOWN');
        // the mirror: highs keep rising, so no bar is a pivot high; the lows swing
        const noHighs = fromPairs(noLows.map((b) => [100 - b.low, 100 - b.high]));
        expect(trend.getPivots(noHighs, 2, 2, 'high')).toEqual([]);
        expect(trend.getPivots(noHighs, 2, 2, 'low').length).toBe(2);
        expect(trend.determineTrendSpec(noHighs).trend).toBe('UNKOWN');
    });

    test('an unknown trend has every flag false', () => {
        expect(trend.determineTrendSpec([])).toEqual({trend: 'UNKOWN', HL: false, HH: false, LL: false, LH: false});
        const oneSwing = rows([4, 6], [16, 18]).slice(0, 8);
        expect(trend.determineTrendSpec(oneSwing))
            .toEqual({trend: 'UNKOWN', HL: false, HH: false, LL: false, LH: false});
    });

    test('an ATR that cannot be read gives a tolerance of 0: any difference is a move', () => {
        const noClose = rows([4, 4.5], [16, 16]).map((b) => Object.assign({}, b, {close: NaN}));
        const found = trend.determineTrendSpec(noClose);
        expect(found.trend).toBe('UP');
        expect(flags(found)).toEqual([true, false, false, false]);
    });

    test('a negative tolerance is read as 0, not as a negative number', () => {
        // with a tolerance of -4 equal lows and highs would all count as moves: every flag true
        const found = trendOf([4, 4], [16, 16], createParams({equalToleranceAtr: -1}));
        expect(flags(found)).toEqual([false, false, false, false]);
        expect(found.trend).toBe('SIDEWAYS');
        expect(trendOf([4, 4.5], [16, 16], createParams({equalToleranceAtr: -1})).trend).toBe('UP');
    });

    test('pivotLen of exactly 1 is read as 1; a value under 1 or no value gives the default of 2', () => {
        // swings of one bar each side: lows 2, 4 and highs 8, 10. Range 2 each bar, ATR 3.5, tolerance 0.875; both
        // pivot gaps are 2
        const tight = fromPairs([[5, 3], [7, 5], [4, 2], [8, 6], [6, 4], [10, 8], [7, 5], [6, 4]]);
        expect(trend.determineTrendSpec(tight, createParams({pivotLen: 1})).trend).toBe('UP');
        expect(trend.determineTrendSpec(tight, createParams({pivotLen: 1.9})).trend).toBe('UP');
        // pivots of 2 bars each side do not exist in this series
        for (const pivotLen of [2, 0, 0.5, -3, undefined]) {
            expect(trend.determineTrendSpec(tight, Object.assign(createParams(), {pivotLen})).trend).toBe('UNKOWN');
        }
        // and the default parameters read swings of 2 bars each side
        expect(trend.determineTrendSpec(rows([4, 6], [16, 18]), Object.assign(createParams(), {pivotLen: 0})).trend)
            .toBe('UP');
    });
});

describe('determineTrendLegacy (before T22: strict comparisons, no tolerance, Strong trends)', () => {
    const legacy = (lows, highs) => trend.determineTrendLegacy(rows(lows, highs), 2);

    test.each([
        ['higher lows and higher highs', [4, 6], [16, 18], 'STRONGUP', [true, true, false, false]],
        ['higher lows and equal highs', [4, 6], [16, 16], 'UP', [true, false, false, false]],
        ['lower lows and lower highs', [6, 4], [18, 16], 'STRONGDOWN', [false, false, true, true]],
        ['equal lows and lower highs', [4, 4], [18, 16], 'DOWN', [false, false, false, true]],
        ['higher lows with lower highs: a mix', [4, 6], [16, 14], 'SIDEWAYS', [true, false, false, true]],
        ['lower lows with higher highs: a mix', [6, 4], [16, 18], 'SIDEWAYS', [false, true, true, false]],
        ['equal lows and equal highs', [4, 4], [16, 16], 'SIDEWAYS', [false, false, false, false]],
        ['equal lows and higher highs', [4, 4], [16, 18], 'SIDEWAYS', [false, true, false, false]],
        ['lower lows and equal highs', [6, 4], [16, 16], 'SIDEWAYS', [false, false, true, false]]
    ])('%s is %s', (name, lows, highs, expected, [HL, HH, LL, LH]) => {
        expect(legacy(lows, highs)).toEqual({trend: expected, HL, HH, LL, LH});
    });

    test('there is no tolerance: a low 0.5 higher is a higher low, where the spec rules call it equal', () => {
        expect(legacy([4, 4.5], [16, 16]).trend).toBe('UP');
        expect(trend.determineTrendSpec(rows([4, 4.5], [16, 16])).trend).toBe('SIDEWAYS');
    });

    test('too few pivots gives no trend and every flag false, so the caller keeps its previous trend', () => {
        const none = {trend: null, HL: false, HH: false, LL: false, LH: false};
        expect(trend.determineTrendLegacy([], 2)).toEqual(none);
        expect(trend.determineTrendLegacy(rows([4, 6], [16, 18]).slice(0, 8), 2)).toEqual(none);
        expect(trend.determineTrendLegacy(rows([4, 6], [16, 18]), 3)).toEqual(none);
    });

    test('pivotCount is the number of pivot highs and lows needed', () => {
        // two pivots of each side are in the series, a third is not
        expect(trend.determineTrendLegacy(rows([4, 6], [16, 18]), 2, 3)).toEqual(
            {trend: null, HL: false, HH: false, LL: false, LH: false});
        expect(trend.determineTrendLegacy(rows([4, 6], [16, 18]), 2, 2).trend).toBe('STRONGUP');
        // the default is 2
        expect(trend.determineTrendLegacy(rows([4, 6], [16, 18]), 2).trend).toBe('STRONGUP');
    });

    describe('pivots one bar each side, found from the newest bar back', () => {
        // lows have two pivots (5 at bar 2, 6 at bar 4) and then only rise. Highs have four pivots: 50 at bar 3, 40 at
        // bar 6, 34 at bar 8 and 36 at bar 10. The newest two of each side are the ones used (34 and 36; 5 and 6).
        const seriesA = fromPairs([[12, 9], [11, 7], [9, 5], [50, 8], [10, 6], [30, 9], [40, 10], [28, 11], [34, 12],
            [29, 13], [36, 14], [25, 15]]);
        // the same series upside down: the highs have the early pivots, the lows the late ones
        const seriesB = fromPairs(seriesA.map((b) => [50 - b.low, 50 - b.high]));

        test('the two newest pivot highs and the two newest pivot lows, whichever side is complete first', () => {
            expect(trend.determineTrendLegacy(seriesA, 1)).toEqual(
                {trend: 'STRONGUP', HL: true, HH: true, LL: false, LH: false});
            expect(trend.determineTrendLegacy(seriesB, 1)).toEqual(
                {trend: 'STRONGDOWN', HL: false, HH: false, LL: true, LH: true});
        });

        test('two pivots on one side only gives no trend: both sides need two', () => {
            // lows have pivots 5 (bar 1) and 6 (bar 3) and then rise; highs rise all the way, so none is a pivot
            const onlyLows = fromPairs([[20, 9], [21, 5], [22, 8], [23, 6], [24, 9], [25, 10], [26, 11], [27, 12]]);
            const none = {trend: null, HL: false, HH: false, LL: false, LH: false};
            expect(trend.determineTrendLegacy(onlyLows, 1)).toEqual(none);
            // the mirror: highs have the pivots, lows fall all the way
            const onlyHighs = fromPairs(onlyLows.map((b) => [50 - b.low, 50 - b.high]));
            expect(trend.determineTrendLegacy(onlyHighs, 1)).toEqual(none);
        });

        test('the pivot size sets the window: with 2 bars each side the lows have one pivot, so no trend', () => {
            expect(trend.determineTrendLegacy(seriesA, 2).trend).toBeNull();
        });

        test('a flat top is a pivot at each of its bars (known defect of the old rule): equal highs', () => {
            // highs 8, 8 side by side are both pivot highs; lows have pivots 1 (bar 1) and 2 (bar 3): a higher low
            const plateau = fromPairs([[7, 3], [8, 1], [8, 3], [7, 2], [11, 3], [12, 4], [13, 5], [14, 6]]);
            expect(trend.determineTrendLegacy(plateau, 1))
                .toEqual({trend: 'UP', HL: true, HH: false, LL: false, LH: false});
        });
    });

    describe('determine', () => {
        test('contextRules legacy gives the legacy trend, with the pivot size and pivotCount it is handed', () => {
            const bars = rows([4, 6], [16, 18]);
            expect(trend.determine(bars, {contextRules: 'legacy', pivotCount: 2}, 2))
                .toEqual(trend.determineTrendLegacy(bars, 2, 2));
            expect(trend.determine(bars, {contextRules: 'legacy', pivotCount: 2}, 2).trend).toBe('STRONGUP');
            expect(trend.determine(bars, {contextRules: 'legacy', pivotCount: 3}, 2).trend).toBeNull();
        });

        test('contextRules spec, and the default, give the spec trend, which never names a Strong trend', () => {
            const bars = rows([4, 6], [16, 18]);
            expect(trend.determine(bars, createParams({contextRules: 'spec'})).trend).toBe('UP');
            expect(trend.determine(bars).trend).toBe('UP');
            // the legacy pivot size is ignored by the spec rules
            expect(trend.determine(bars, createParams(), 9)).toEqual(trend.determineTrendSpec(bars));
        });
    });

    test('the trend names are the keys the engine reads', () => {
        expect(trend.TREND).toEqual({UP: 'UP', STRONGUP: 'STRONGUP', DOWN: 'DOWN', STRONGDOWN: 'STRONGDOWN',
            SIDEWAYS: 'SIDEWAYS', UNKNOWN: 'UNKOWN'});
    });
});

describe('specRetainFromIndex: the oldest bar the spec trend can read on its next call (issue #134)', () => {
    // A zigzag of one bar each side: bar i is a pivot high when i is odd and a pivot low when i is even, so each side
    // has a pivot every 2 bars. With pivotLen 1 the newest pivot of a side is at most bars.length - 2.
    const zigzag = (n) => fromPairs(Array.from({length: n}, (_, i) => (i % 2 ? [3, 1] : [1, -1])));
    const P1 = (extra) => Object.assign(createParams({pivotLen: 1}), extra);

    test('the oldest bar of the third newest pivot of the side that reaches back furthest, less its left bars', () => {
        // 30 bars, pivotLen 1: pivot lows at 28, 26, 24 and pivot highs at 27, 25, 23. The third newest of the
        // highs is bar 23, less 1 left bar: 22. A short ATR period (1) keeps only 2 bars, so the pivots are the limit.
        expect(trend.specRetainFromIndex(zigzag(30), P1({atrPeriod: 1}))).toBe(22);
        // and with 31 bars every pivot moves one bar on
        expect(trend.specRetainFromIndex(zigzag(31), P1({atrPeriod: 1}))).toBe(23);
        expect(trend.specRetainFromIndex(zigzag(32), P1({atrPeriod: 1}))).toBe(24);
    });

    test('the newest atrPeriod + 1 bars are kept when they reach back further than the pivots', () => {
        // 30 bars: the default ATR period 14 keeps 15 bars, from index 15, which is older than the pivots' 22
        expect(trend.specRetainFromIndex(zigzag(30), P1())).toBe(15);
        expect(trend.specRetainFromIndex(zigzag(30), P1({atrPeriod: 20}))).toBe(9);
        expect(trend.specRetainFromIndex(zigzag(30), P1({atrPeriod: 3}))).toBe(22);
    });

    test('atrPeriod 1 is read as 1; under 1 or none gives the default 14; a fraction is floored', () => {
        expect(trend.specRetainFromIndex(zigzag(30), P1({atrPeriod: 1}))).toBe(22);
        for (const atrPeriod of [0, 0.5, -2, undefined]) {
            expect(trend.specRetainFromIndex(zigzag(30), P1({atrPeriod}))).toBe(15);
        }
        expect(trend.specRetainFromIndex(zigzag(30), P1({atrPeriod: 20.7}))).toBe(9);
    });

    test('the answer is never negative: a short series keeps every bar', () => {
        // 12 bars hold five pivots of each side, so the pivots reach back to index 4, but 12 - 15 < 0 bars of ATR
        expect(trend.specRetainFromIndex(zigzag(12), P1())).toBe(0);
    });

    test('fewer than three pivots on either side keeps every bar', () => {
        // 7 bars: pivot highs at 5, 3, 1 (three) but pivot lows at 4, 2 only (two)
        expect(trend.specRetainFromIndex(zigzag(7), P1({atrPeriod: 1}))).toBe(0);
        // and the mirror: pivot lows at 5, 3, 1 and pivot highs at 4, 2
        const flipped = fromPairs(zigzag(7).map((b) => [-b.low, -b.high]));
        expect(trend.specRetainFromIndex(flipped, P1({atrPeriod: 1}))).toBe(0);
        // 8 bars: pivot lows at 6, 4, 2 and pivot highs at 5, 3, 1: three of each is enough; the third highs is bar 1
        expect(trend.specRetainFromIndex(zigzag(8), P1({atrPeriod: 1}))).toBe(0);
        // 9 bars: lows 6, 4, 2 (bar 8, the last, is too new) and highs 7, 5, 3: the third low is bar 2, less 1 left
        // bar
        expect(trend.specRetainFromIndex(zigzag(9), P1({atrPeriod: 1}))).toBe(1);
    });

    test('fewer than three pivots on one side keeps every bar, however many the other side has', () => {
        // lows fall until two pivot lows near the end (bars 10 and 12); the highs swing, a pivot every 2 bars
        const lows = [50, 48, 46, 44, 42, 40, 38, 36, 34, 32, 30, 33, 28, 31];
        const twoLows = fromPairs(lows.map((low, i) => [i % 2 ? 70 : 60, low]));
        expect(trend.getPivots(twoLows, 1, 9, 'low')).toEqual([30, 28]);
        expect(trend.getPivots(twoLows, 1, 9, 'high').length).toBeGreaterThanOrEqual(3);
        expect(trend.specRetainFromIndex(twoLows, P1({atrPeriod: 1}))).toBe(0);
        // the mirror: two pivot highs and many pivot lows
        const twoHighs = fromPairs(twoLows.map((b) => [-b.low, -b.high]));
        expect(trend.getPivots(twoHighs, 1, 9, 'high').length).toBe(2);
        expect(trend.specRetainFromIndex(twoHighs, P1({atrPeriod: 1}))).toBe(0);
    });

    test('a flat top or bottom is one pivot, its first bar, so it is counted once', () => {
        // period 3, one bar each side: a trough, then two bars level at the top. The pivot highs are the first bar of
        // each plateau and the pivot lows are the troughs.
        const plateaus = fromPairs(Array.from({length: 29}, (_, i) => [[2, 5, 5][i % 3], [0, 3, 3][i % 3]]));
        // 29 bars: pivot highs at 25, 22, 19 and pivot lows at 27, 24, 21: the highs reach back to 19, less 1: 18
        expect(trend.getPivots(plateaus, 1, 99, 'high').length).toBe(9);
        expect(trend.specRetainFromIndex(plateaus, P1({atrPeriod: 1}))).toBe(18);
        // the same shape upside down: flat bottoms, and the lows now reach back furthest
        const flipped = fromPairs(plateaus.map((b) => [-b.low, -b.high]));
        expect(trend.specRetainFromIndex(flipped, P1({atrPeriod: 1}))).toBe(18);
    });

    test('pivotLen under 1 or missing gives the default of 2; a fraction is floored', () => {
        const wave = fromPairs(Array.from({length: 40}, (_, i) => {
            const mid = [0, 2, 4, 2][i % 4];
            return [mid + 0.5, mid - 0.5];
        }));
        for (const pivotLen of [0, 0.5, -1, undefined]) {
            expect(trend.specRetainFromIndex(wave, createParams({atrPeriod: 1, pivotLen}))).toBe(24);
        }
        expect(trend.specRetainFromIndex(wave, createParams({atrPeriod: 1, pivotLen: 2.9}))).toBe(24);
    });

    test('no bars, or not an array: 0', () => {
        expect(trend.specRetainFromIndex([], P1())).toBe(0);
        expect(trend.specRetainFromIndex(undefined, P1())).toBe(0);
        expect(trend.specRetainFromIndex('x', P1())).toBe(0);
    });

    test('pivotLen 2: three pivots of each side, each with 2 left bars', () => {
        // period 4: mids 0, 2, 4, 2 repeating: a pivot high every 4 bars (bars 2, 6, ...), a pivot low (4, 8, ...)
        const wave = fromPairs(Array.from({length: 40}, (_, i) => {
            const mid = [0, 2, 4, 2][i % 4];
            return [mid + 0.5, mid - 0.5];
        }));
        // pivot highs at 34, 30, 26 and pivot lows at 36, 32, 28: the highs reach back to 26, less 2 left bars: 24
        expect(trend.specRetainFromIndex(wave, createParams({atrPeriod: 1}))).toBe(24);
        // the default ATR period keeps 15 bars from index 25, which is newer than 24: the pivots are the limit
        expect(trend.specRetainFromIndex(wave)).toBe(24);
        expect(trend.specRetainFromIndex(wave, createParams({atrPeriod: 20}))).toBe(19);
    });

    test('a window cut at the answer gives the same trend as every bar, for every length of a long series', () => {
        // a deterministic pseudo-random walk (a linear congruential generator, so the series never changes)
        let seed = 12345;
        const next = () => {
            seed = (seed * 1103515245 + 12345) % 2147483648;
            return seed / 2147483648;
        };
        let price = 100;
        const all = [];
        for (let i = 0; i < 260; i++) {
            price += (next() - 0.5) * 6;
            const high = price + next() * 2;
            const low = price - next() * 2;
            all.push(bar(i, high, low));
        }
        const params = createParams();
        let window = [];
        let kept = 0;
        for (const b of all) {
            window.push(b);
            const found = trend.determineTrendSpec(window, params);
            expect(found).toEqual(trend.determineTrendSpec(all.slice(0, window.length + kept), params));
            const from = trend.specRetainFromIndex(window, params);
            expect(from).toBeGreaterThanOrEqual(0);
            expect(from).toBeLessThanOrEqual(window.length);
            window = window.slice(from);
            kept += from;
        }
        // the window stayed small
        expect(window.length).toBeLessThan(120);
    });
});
