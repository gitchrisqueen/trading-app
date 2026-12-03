/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// The slow trend and its gate (variant V02, src/engine/slowtrend.js, docs/variant-slow-trend.md), on hand-built
// daily bars. Deribit's daily bar opens (and the previous one closes) at 08:00 UTC.

const slowtrend = require('../src/engine/slowtrend');
const tsmom = require('../src/strategies/tsmom');

const DAY = 24 * 3600 * 1000;
// 2025-01-01 08:00 UTC: the open of a Deribit daily bar
const D0 = Date.UTC(2025, 0, 1, 8);

/** Daily bars opened at D0, D0 + 1 day, ... with these closes. */
function daily(closes) {
    return closes.map((close, i) => ({time: D0 + i * DAY, open: close, high: close, low: close, close: close}));
}

/** The time the bar at index i closes. */
const closeOf = (i) => D0 + (i + 1) * DAY;

/** n closes rising by 1 a day from `start` (n >= 85 gives every lookback). */
const rising = (n, start = 100) => Array.from({length: n}, (_, i) => start + i);
const falling = (n, start = 1000) => Array.from({length: n}, (_, i) => start - i);

describe('slowTrend: the benchmark direction on closed daily bars', () => {
    test('rising closes: every sign +1, direction up', () => {
        const bars = daily(rising(85));
        const t = slowtrend.slowTrend(bars, closeOf(84));
        expect(t).toEqual({direction: 1, blend: 1, signs: {28: 1, 56: 1, 84: 1}, barTime: D0 + 84 * DAY,
            reason: null});
    });

    test('falling closes: direction down', () => {
        const t = slowtrend.slowTrend(daily(falling(85)), closeOf(84));
        expect(t.direction).toBe(-1);
        expect(t.signs).toEqual({28: -1, 56: -1, 84: -1});
    });

    test('mixed signs: the sign of their mean', () => {
        // close(84) = 150; 28 back (index 56) = 100 (up), 56 back (index 28) = 200 (down), 84 back (index 0) = 140 (up)
        const closes = rising(85);
        closes[84] = 150;
        closes[56] = 100;
        closes[28] = 200;
        closes[0] = 140;
        const t = slowtrend.slowTrend(daily(closes), closeOf(84));
        expect(t.signs).toEqual({28: 1, 56: -1, 84: 1});
        expect(t.blend).toBeCloseTo(1 / 3, 12);
        expect(t.direction).toBe(1);
    });

    test('flat: a zero return and two opposite signs give a blend of 0', () => {
        const closes = rising(85);
        closes[84] = 150;
        closes[56] = 150; // 28 days: 0
        closes[28] = 200; // 56 days: down
        closes[0] = 100;  // 84 days: up
        const t = slowtrend.slowTrend(daily(closes), closeOf(84));
        expect(t.signs).toEqual({28: 0, 56: -1, 84: 1});
        expect(t).toMatchObject({blend: 0, direction: 0, reason: null});
    });

    test('too little history: 84 closed bars give no direction, 85 do (the boundary day)', () => {
        const bars = daily(rising(85));
        const short = slowtrend.slowTrend(bars.slice(1), closeOf(84));
        expect(short).toMatchObject({direction: null, blend: null, reason: 'no daily close 84 days back'});
        expect(slowtrend.slowTrend(bars, closeOf(84)).direction).toBe(1);
        expect(slowtrend.slowTrend(daily(rising(20)), closeOf(19)).reason).toBe('no daily close 28 days back');
    });

    test('a missing daily close (a gap) gives no direction', () => {
        const bars = daily(rising(85)).filter((b, i) => i !== 28);
        expect(slowtrend.slowTrend(bars, closeOf(84))).toMatchObject({direction: null,
            reason: 'no daily close 56 days back'});
    });

    test('no closed bar at all', () => {
        expect(slowtrend.slowTrend([], D0)).toEqual({direction: null, blend: null, signs: {}, barTime: null,
            reason: 'no closed daily bar'});
        // The only bar is still forming
        expect(slowtrend.slowTrend(daily([100]), D0 + DAY - 1).reason).toBe('no closed daily bar');
    });

    test('a bar counts from the instant it closes (08:00 UTC), not a millisecond before', () => {
        // 86 bars: index 85 closes at closeOf(85). One ms earlier the last closed bar is index 84.
        const closes = rising(86);
        closes[85] = 1; // makes the 85-bar view down on every lookback
        const bars = daily(closes);
        expect(slowtrend.slowTrend(bars, closeOf(85) - 1)).toMatchObject({barTime: D0 + 84 * DAY, direction: 1});
        expect(slowtrend.slowTrend(bars, closeOf(85))).toMatchObject({barTime: D0 + 85 * DAY, direction: -1});
    });

    test('no lookahead: the forming bar and every later bar change nothing', () => {
        const bars = daily(rising(85));
        const now = closeOf(84) + 6 * 3600 * 1000; // 14:00 UTC, the next bar forming
        const before = slowtrend.slowTrend(bars, now);
        const later = bars.concat(daily(Array(40).fill(1)).map((b, i) => Object.assign({}, b,
            {time: D0 + (85 + i) * DAY})));
        expect(slowtrend.slowTrend(later, now)).toEqual(before);
        // Unordered input, and a Map's values, give the same answer
        expect(slowtrend.slowTrend(later.slice().reverse(), now)).toEqual(before);
        expect(slowtrend.slowTrend(new Map(later.map((b) => [b.time, b])).values(), now)).toEqual(before);
    });

    test('the lookbacks are the benchmark\'s, and the direction is the benchmark\'s on the same closes', () => {
        expect(slowtrend.LOOKBACK_DAYS).toEqual(tsmom.DEFAULTS.lookbackDays);
        // A seeded random walk with flat days, compared on every day that has the history
        let seed = 7;
        const rand = () => {
            seed = (seed * 1103515245 + 12345) % 2147483648;
            return seed / 2147483648;
        };
        const closes = [100];
        for (let i = 1; i < 400; i++) {
            const r = rand();
            closes.push(r < 0.1 ? closes[i - 1] : closes[i - 1] * (1 + (r - 0.52) * 0.08));
        }
        const bars = daily(closes);
        const map = new Map(bars.map((b) => [b.time, b.close]));
        const directions = new Set();
        for (let i = 84; i < bars.length; i++) {
            const mine = slowtrend.slowTrend(bars, closeOf(i));
            const theirs = tsmom.signal(map, bars[i].time, tsmom.DEFAULTS);
            expect(theirs.reason).toBeNull();
            expect(mine.direction).toBe(theirs.direction);
            expect(mine.blend).toBe(theirs.blend);
            directions.add(mine.direction);
        }
        expect([...directions].sort()).toEqual([-1, 1]);
    });
});

describe('blockReason and check: the gate', () => {
    test.each([
        ['buy', -1, slowtrend.REASON],
        ['sell', 1, slowtrend.REASON],
        ['buy', 1, null],
        ['sell', -1, null],
        ['buy', 0, null],
        ['sell', 0, null],
        ['buy', null, null],
        ['sell', null, null],
    ])('%s against direction %p: %p', (side, direction, expected) => {
        expect(slowtrend.blockReason(side, {direction})).toBe(expected);
    });

    test('check is null when the gate is off or absent, and gives the reason and the facts when on', () => {
        const bars = daily(falling(85));
        expect(slowtrend.check({}, 'buy', bars, closeOf(84))).toBeNull();
        expect(slowtrend.check({slowTrendGate: 'off'}, 'buy', bars, closeOf(84))).toBeNull();
        const on = slowtrend.check({slowTrendGate: 'on'}, 'buy', bars, closeOf(84));
        expect(on.blocked).toBe('Against the slow trend');
        expect(on.slowTrend).toMatchObject({direction: -1, barTime: D0 + 84 * DAY});
        expect(slowtrend.check({slowTrendGate: 'on'}, 'sell', bars, closeOf(84)).blocked).toBeNull();
    });

    test('too little history blocks nothing', () => {
        const on = slowtrend.check({slowTrendGate: 'on'}, 'buy', daily(falling(84)), closeOf(83));
        expect(on).toMatchObject({blocked: null, slowTrend: {direction: null}});
    });
});

describe('assertSlowTrendGate and dailyRole', () => {
    test('absent, off and on are accepted; anything else is refused', () => {
        expect(() => slowtrend.assertSlowTrendGate({})).not.toThrow();
        expect(() => slowtrend.assertSlowTrendGate({slowTrendGate: 'off'})).not.toThrow();
        expect(() => slowtrend.assertSlowTrendGate({slowTrendGate: 'on'})).not.toThrow();
        for (const bad of ['ON', true, 1, null, '']) {
            expect(() => slowtrend.assertSlowTrendGate({slowTrendGate: bad}))
                .toThrow('slowTrendGate must be one of off, on');
        }
    });

    test('on needs a daily timeframe; off does not', () => {
        const hourly = {HTF: 60, ITF: 15, LTF: 5};
        expect(() => slowtrend.assertSlowTrendGate({slowTrendGate: 'on'}, hourly))
            .toThrow("slowTrendGate 'on' reads the daily bar");
        expect(() => slowtrend.assertSlowTrendGate({slowTrendGate: 'off'}, hourly)).not.toThrow();
        expect(() => slowtrend.assertSlowTrendGate({slowTrendGate: 'on'}, {HTF: '1D', ITF: 60, LTF: 15}))
            .not.toThrow();
    });

    test('the daily role is the timeframe of 1440 minutes, in any notation', () => {
        expect(slowtrend.dailyRole({HTF: '1D', ITF: 60, LTF: 15})).toBe('HTF');
        expect(slowtrend.dailyRole({HTF: 1440, ITF: 5, LTF: 1})).toBe('HTF');
        expect(slowtrend.dailyRole({HTF: '1W', ITF: '1D', LTF: 240})).toBe('ITF');
        expect(slowtrend.dailyRole({HTF: '1M', ITF: '1W', LTF: '1D'})).toBe('LTF');
        expect(slowtrend.dailyRole({HTF: 60, ITF: 15, LTF: 5})).toBeNull();
    });
});
