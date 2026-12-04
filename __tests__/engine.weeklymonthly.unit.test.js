/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Issue #155, the engine side: the weekly and monthly presets start, a month bar closes at the next month's start,
// and the length of a month no longer depends on the wall clock. Before this, `utils.getTimeFrameInMinutes('1M')`
// read the number of days of the wall clock's current month, so the same backtest could give another answer on
// another date. It is now a nominal 30 days (as `market.timeframeMinutes`), and `utils.getBarCloseTime` gives a month
// bar's real close for the closed-bar checks. No other timeframe's numbers change (the first describe below).

const tlUtils = require('../src/utils');
const market = require('../src/engine/market');
const {createParams} = require('../src/engine/params');
const TradingLogic = require('../src/tradinglogic');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const D8 = (y, m, d) => Date.UTC(y, m, d, 8);

describe('every timeframe the existing presets and fixtures use keeps its length and its close', () => {
    // daily 1D/60/15, hourly 60/15/5, legacy 30/5/1 and 1D/180/60, the test harness 15/5/1, numeric 1440 and 240
    test.each([[1, 1], [5, 5], [15, 15], [30, 30], [60, 60], [180, 180], [240, 240], [1440, 1440], ['1D', 1440],
        ['60', 60], ['1H', 60], ['1W', 10080]])('%j is %i minutes and closes that long after it opens',
    (tf, minutes) => {
        expect(tlUtils.getTimeFrameInMinutes(tf)).toBe(minutes);
        const t = Date.UTC(2024, 1, 29, 8);
        expect(tlUtils.getBarCloseTime(tf, t)).toBe(t + minutes * MIN);
    });
});

describe('a month', () => {
    afterEach(() => jest.useRealTimers());

    test('is a nominal 30 days whatever the wall clock says (it was the wall clock month: 28 to 31 days)', () => {
        const seen = [];
        for (const now of [Date.UTC(2025, 1, 10), Date.UTC(2025, 3, 10), Date.UTC(2025, 6, 10)]) {
            jest.useFakeTimers().setSystemTime(now);
            seen.push(tlUtils.getTimeFrameInMinutes('1M'), tlUtils.getTimeFrameInMinutes('6m'));
        }
        expect(seen).toEqual([43200, 259200, 43200, 259200, 43200, 259200]);
        expect(tlUtils.getTimeFrameInMinutes('1M')).toBe(market.timeframeMinutes('1M'));
    });

    test.each([
        ['31-day January', D8(2024, 0, 1), D8(2024, 1, 1)],
        ['29-day February of 2024', D8(2024, 1, 1), D8(2024, 2, 1)],
        ['28-day February of 2025', D8(2025, 1, 1), D8(2025, 2, 1)],
        ['30-day April', D8(2024, 3, 1), D8(2024, 4, 1)],
        ['December into January', D8(2024, 11, 1), D8(2025, 0, 1)],
    ])('a %s bar closes on the next 1st at 08:00 UTC', (name, open, close) => {
        expect(tlUtils.getBarCloseTime('1M', open)).toBe(close);
        expect(tlUtils.getBarCloseTime('1m', open)).toBe(close);
    });

    test('two months close two calendar months later', () => {
        expect(tlUtils.getBarCloseTime('2M', D8(2024, 11, 1))).toBe(D8(2025, 1, 1));
    });
});

describe('TradingLogic on the monthly and weekly presets', () => {
    function make(params, now) {
        const connector = new FakeDataConnector();
        const clock = {now: () => now.value};
        const tl = new TradingLogic(connector, false, {clock: clock, params: params});
        return {tl, connector};
    }

    test('the monthly preset constructs live with 1M / 1W / 1D', () => {
        const {tl} = make({timeframePreset: 'monthly'}, {value: D8(2024, 2, 1)});
        expect([tl.HTF, tl.ITF, tl.LTF]).toEqual(['1M', '1W', '1D']);
    });

    test('a 31-day month bar is not closed one day after 30 days, and is closed at the next 1st 08:00', () => {
        const now = {value: D8(2024, 0, 31)};
        const {tl} = make({timeframePreset: 'monthly'}, now);
        tl.barMap.set('1M', new Map());
        tl.addBarToMap('1M', {time: D8(2024, 0, 1), open: 1, high: 2, low: 0.5, close: 1.5});
        expect(tl.getClosedBars('1M')).toEqual([]);
        now.value = D8(2024, 1, 1) - 1;
        expect(tl.getClosedBars('1M')).toEqual([]);
        now.value = D8(2024, 1, 1);
        expect(tl.getClosedBars('1M').map((b) => b.time)).toEqual([D8(2024, 0, 1)]);
    });

    test('a 29-day month bar is closed at the next 1st 08:00, not one day later', () => {
        const now = {value: D8(2024, 2, 1)};
        const {tl} = make({timeframePreset: 'monthly'}, now);
        tl.barMap.set('1M', new Map());
        tl.addBarToMap('1M', {time: D8(2024, 1, 1), open: 1, high: 2, low: 0.5, close: 1.5});
        expect(tl.getClosedBars('1M').map((b) => b.time)).toEqual([D8(2024, 1, 1)]);
    });

    test.each([
        ['monthly', {timeframePreset: 'monthly'}, {HTF: 730, ITF: 364, LTF: 93}],
        ['weekly with a 60-minute LTF', {timeframePreset: 'weekly', weeklyLtfMinutes: 60},
            {HTF: 364, ITF: 93, LTF: 31}],
    ])('getAPIBars loads the %s history windows', async (name, params, days) => {
        const now = {value: Date.UTC(2024, 5, 1)};
        const {tl, connector} = make(params, now);
        for (const role of ['HTF', 'ITF', 'LTF']) {
            tl.barMap.set(tl[role], new Map());
            connector.calls.length = 0;
            await tl.getAPIBars(tl[role]);
            const first = connector.callsTo('getBars')[0].args;
            expect(now.value - first[1]).toBe(days[role] * DAY);
            expect(first[3]).toBe(tl[role]);
        }
    });

    test('historyDaysFor: the weekly preset is weekly with either LTF; a custom triple keeps the fallback', () => {
        const weekly = (ltf) => market.resolveTimeframes(
            createParams({timeframePreset: 'weekly', weeklyLtfMinutes: ltf}));
        expect(market.historyDaysFor(weekly(240))).toEqual({HTF: 364, ITF: 93, LTF: 31});
        expect(market.historyDaysFor(weekly(60))).toEqual({HTF: 364, ITF: 93, LTF: 31});
        expect(market.historyDaysFor({HTF: '1W', ITF: '1D', LTF: 15})).toEqual({HTF: 93, ITF: 31, LTF: 3});
    });
});
