/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Issue #155, the live side: Deribit's chart data stops at 1D, so the connector builds 1W and 1M bars from its daily
// bars through the backtest aggregator (`barsFromDays`), with the same boundaries: a Deribit day opens at 08:00 UTC,
// a week on Monday at 08:00 UTC, a month on the 1st at 08:00 UTC. A faked client stands in for the API: no network.

const EventEmitter = require('events');
const Deribit = require('../src/deribit');
const {Aggregator, MONTH_MINUTES, barsFromDays} = require('../src/backtest/aggregator');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');

const INSTRUMENT = 'BTC-PERPETUAL';
const DAY = 24 * 60 * 60 * 1000;
const D8 = (y, m, d) => Date.UTC(y, m, d, 8);

/** Daily bars from `from` to `to` (exclusive): open = 100 + i, high +2, low -1, close +1. */
function days(from, to, set = {}) {
    const out = [];
    for (let t = from, i = 0; t < to; t += DAY, i++) {
        out.push(Object.assign({time: t, open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i}, set[t] || {}));
    }
    return out;
}

/**
 * A faked client: chart data answers from `history` (daily bars) for '1D', and channels through an EventEmitter.
 * `api.failNext` holds the outcomes of the next chart requests in turn: 'reject', 'error' (a JSON-RPC error) or
 * 'status' (a result whose status is neither ok nor no_data).
 */
function makeApi(history = []) {
    const emitter = new EventEmitter();
    const api = {
        WSdomain: 'test.deribit.com',
        authenticated: true,
        failNext: [],
        get_tradingview_chart_data: jest.fn((instrument, start, stop, resolution) => {
            const fail = api.failNext.shift();
            if (fail === 'reject') {
                return Promise.reject(new Error('Not connected.'));
            }
            if (fail === 'error') {
                return Promise.resolve({error: {code: 10028, message: 'too_many_requests'}});
            }
            if (fail === 'status') {
                return Promise.resolve({result: {status: 'error'}});
            }
            const bars = resolution === '1D' ? history.filter((b) => b.time >= start && b.time <= stop) : [];
            return Promise.resolve({result: {status: bars.length ? 'ok' : 'no_data', ticks: bars.map((b) => b.time),
                open: bars.map((b) => b.open), high: bars.map((b) => b.high), low: bars.map((b) => b.low),
                close: bars.map((b) => b.close)}});
        }),
        subscribe: jest.fn((scope, channel) => Promise.resolve({result: [channel]})),
        on: jest.fn((channel, cb) => emitter.on(channel, cb)),
        listeners: (channel) => emitter.listeners(channel),
        deliver: (channel, data) => Promise.all(emitter.listeners(channel).map((cb) => cb(data))),
        history: history
    };
    return api;
}

function connector(api) {
    const dbit = new Deribit(api, false);
    jest.spyOn(dbit, 'log').mockImplementation(() => Promise.resolve());
    return dbit;
}

afterEach(() => jest.useRealTimers());

describe('getBars for 1W and 1M', () => {
    test('a week asks for Deribit days from Monday 08:00; hand-computed bars, the forming week last', async () => {
        // Days from Monday 2024-01-01 (i = 0) to Wednesday 2024-01-17 (forming). The week of 2024-01-08 (i = 7..13) is
        // whole; the week of 2024-01-15 has three days so far (i = 14..16).
        const api = makeApi(days(D8(2024, 0, 1), D8(2024, 0, 18)));
        const bars = await connector(api).getBars(INSTRUMENT, D8(2024, 0, 3), D8(2024, 0, 17), '1W');

        expect(api.get_tradingview_chart_data).toHaveBeenCalledWith(INSTRUMENT, D8(2024, 0, 1), D8(2024, 0, 17), '1D');
        // A bar opens at or after `start`: the week of 2024-01-01 opened before it and is left out, as Deribit does
        expect(bars).toEqual([
            {time: D8(2024, 0, 8), open: 107, high: 115, low: 106, close: 114},
            {time: D8(2024, 0, 15), open: 114, high: 118, low: 113, close: 117},
        ]);
    });

    test('a month is the Deribit days that open in it: January 31 days, leap February 29, March forming', async () => {
        const history = days(D8(2024, 0, 1), D8(2024, 2, 4),
            {[D8(2024, 0, 31)]: {high: 500}, [D8(2024, 1, 1)]: {low: 1}});
        const api = makeApi(history);
        const bars = await connector(api).getBars(INSTRUMENT, D8(2024, 0, 1), D8(2024, 2, 3), '1M');

        expect(bars).toEqual([
            {time: D8(2024, 0, 1), open: 100, high: 500, low: 99, close: 131},
            {time: D8(2024, 1, 1), open: 131, high: 161, low: 1, close: 160},
            {time: D8(2024, 2, 1), open: 160, high: 164, low: 159, close: 163},
        ]);
    });

    test('the bars equal the backtest aggregator\'s bars from the same days (one code path)', async () => {
        const history = days(D8(2023, 10, 20), D8(2024, 1, 10));
        const offsets = HistoricalDataConnector.VENUES.deribit.barOffsetsMinutes;
        for (const [tf, minutes] of [['1W', 10080], ['1M', MONTH_MINUTES]]) {
            const agg = new Aggregator({timeframes: [minutes], baseMinutes: 1440, baseOffset: 480,
                calendarMonth: tf === '1M', offsets: offsets});
            const strip = ({time, open, high, low, close}) => ({time, open, high, low, close});
            const closed = history.flatMap((d) => agg.push(Object.assign({volume: 0}, d))).map((e) => e.bar)
                .filter((b) => b.time >= D8(2023, 10, 20)).map(strip);
            const live = await connector(makeApi(history)).getBars(INSTRUMENT, D8(2023, 10, 20), D8(2024, 1, 9), tf);
            expect(closed.length).toBeGreaterThan(1);
            expect(live.slice(0, closed.length)).toEqual(closed);
        }
    });

    test('more than 1000 days are read in requests of at most 1000 days', async () => {
        const api = makeApi([]);
        await connector(api).getBars(INSTRUMENT, D8(2019, 0, 1), D8(2024, 0, 1), '1M');
        const calls = api.get_tradingview_chart_data.mock.calls;
        expect(calls.length).toBe(2);
        expect(calls.every((c) => c[3] === '1D' && c[2] - c[1] <= 999 * DAY)).toBe(true);
        expect(calls[1][1]).toBe(calls[0][2] + DAY);
    });

    test('daily bars off the 08:00 UTC grid give no bars and a log line', async () => {
        const api = makeApi(days(Date.UTC(2024, 0, 1), Date.UTC(2024, 0, 9)));
        const dbit = connector(api);
        expect(await dbit.getBars(INSTRUMENT, D8(2024, 0, 1), D8(2024, 0, 9), '1W')).toEqual([]);
        expect(dbit.log).toHaveBeenCalledWith(expect.stringMatching(/weekly bars from daily bars/), expect.anything());
    });

    test.each([['reject'], ['error'], ['status']])('a failed request (%s) in a later chunk gives no bars, not part',
        async (mode) => {
            const api = makeApi(days(D8(2019, 0, 1), D8(2024, 0, 1)));
            api.failNext = [undefined, mode];
            const dbit = connector(api);
            expect(await dbit.getBars(INSTRUMENT, D8(2019, 0, 1), D8(2024, 0, 1), '1M')).toEqual([]);
            expect(dbit.log).toHaveBeenCalledWith('No monthly bars: a daily bar request failed.');
        });

    test('a day missing between the first and the last day read gives no bars', async () => {
        const api = makeApi(days(D8(2024, 0, 1), D8(2024, 0, 20)).filter((d) => d.time !== D8(2024, 0, 10)));
        const dbit = connector(api);
        expect(await dbit.getBars(INSTRUMENT, D8(2024, 0, 1), D8(2024, 0, 19), '1W')).toEqual([]);
        expect(dbit.log).toHaveBeenCalledWith('No weekly bars: a day is missing from the daily bars.');
    });

    test('no data before the instrument existed is not a failure: the bars start with its first day', async () => {
        const api = makeApi(days(D8(2024, 0, 10), D8(2024, 0, 20)));
        const bars = await connector(api).getBars(INSTRUMENT, D8(2023, 11, 1), D8(2024, 0, 19), '1W');
        expect(bars.map((b) => b.time)).toEqual([D8(2024, 0, 8), D8(2024, 0, 15)]);
    });

    test('any other resolution is asked of Deribit as before', async () => {
        const api = makeApi([]);
        await connector(api).getBars(INSTRUMENT, 1, 2, '15');
        await connector(api).getBars(INSTRUMENT, 1, 2, '1D');
        expect(api.get_tradingview_chart_data.mock.calls.map((c) => c[3])).toEqual(['15', '1D']);
    });
});

describe('barsFromDays and Aggregator.forming', () => {
    test('a week by default (no month); a day given twice counts once, the later copy; volume defaults to 0', () => {
        const d = days(D8(2024, 0, 8), D8(2024, 0, 10));
        const bars = barsFromDays(d.concat([Object.assign({}, d[1], {close: 50, volume: 3})]),
            {minutes: 10080, offsetMinutes: 6240, dayOffset: 480});
        expect(bars).toEqual([{time: D8(2024, 0, 8), open: 100, high: 103, low: 99, close: 50, volume: 3,
            minutes: 2 * 1440, incomplete: true}]);
    });

    test('forming is null with no bucket open and refuses a timeframe that is not configured', () => {
        const agg = new Aggregator({timeframes: [60]});
        expect(agg.forming(60)).toBeNull();
        expect(() => agg.forming(15)).toThrow(RangeError);
    });
});

describe('subscribeBars for 1W and 1M', () => {
    const CHANNEL = `chart.trades.${INSTRUMENT}.1D`;
    const update = (tick, close, extra = {}) => Object.assign({tick, open: close, high: close + 1, low: close - 1,
        close, volume: 1}, extra);

    test('the current week so far is read first; each daily update gives the whole week bar', async () => {
        jest.useFakeTimers().setSystemTime(D8(2024, 0, 10) + 3600 * 1000);   // Wednesday, the week of 2024-01-08
        const api = makeApi(days(D8(2024, 0, 1), D8(2024, 0, 11)));          // up to Wednesday's forming day
        const seen = [];
        await connector(api).subscribeBars(INSTRUMENT, '1W', (bar) => seen.push(bar));

        expect(api.subscribe).toHaveBeenCalledWith('private', CHANNEL);
        // Wednesday's day trades on: its high reaches 300
        await api.deliver(CHANNEL, update(D8(2024, 0, 10), 250, {high: 300}));
        // Monday 2024-01-08 (i = 7) opened the week; Tuesday i = 8
        expect(seen).toEqual([{tick: D8(2024, 0, 8), open: 107, high: 300, low: 106, close: 250, volume: 1}]);

        // The first day of the next week starts a new bar; a late update for the old week is ignored
        await api.deliver(CHANNEL, update(D8(2024, 0, 15), 90));
        await api.deliver(CHANNEL, update(D8(2024, 0, 14), 999));
        expect(seen.slice(1)).toEqual([{tick: D8(2024, 0, 15), open: 90, high: 91, low: 89, close: 90, volume: 1}]);
    });

    test('a monthly listener reads the month so far, and a message without a tick is ignored', async () => {
        jest.useFakeTimers().setSystemTime(D8(2024, 1, 2) + 1000);
        const api = makeApi(days(D8(2024, 0, 30), D8(2024, 1, 3)));
        const seen = [];
        await connector(api).subscribeBars(INSTRUMENT, '1M', (bar) => seen.push(bar));
        await api.deliver(CHANNEL, {close: 1});
        await api.deliver(CHANNEL, update(D8(2024, 1, 2), 150));
        // February so far: the 1st (i = 2) and the 2nd's update
        expect(seen).toEqual([{tick: D8(2024, 1, 1), open: 102, high: 151, low: 101, close: 150, volume: 1}]);
    });

    test('1D, 1W and 1M share the daily channel: one handler, each listener gets each message', async () => {
        jest.useFakeTimers().setSystemTime(D8(2024, 0, 10) + 1000);
        const api = makeApi(days(D8(2024, 0, 1), D8(2024, 0, 11)));
        const dbit = connector(api);
        const seen = {D: [], W: [], M: []};
        await dbit.subscribeBars(INSTRUMENT, '1D', (bar) => seen.D.push(bar.tick));
        await dbit.subscribeBars(INSTRUMENT, '1W', (bar) => seen.W.push(bar.tick));
        await dbit.subscribeBars(INSTRUMENT, '1M', (bar) => seen.M.push(bar.tick));
        // A second 1D subscribe (a restart of the engine's subscriptions) replaces only the 1D listener
        await dbit.subscribeBars(INSTRUMENT, '1D', (bar) => seen.D.push(-bar.tick));

        await api.deliver(CHANNEL, update(D8(2024, 0, 10), 120));

        expect(api.listeners(CHANNEL)).toHaveLength(1);
        expect(seen).toEqual({D: [-D8(2024, 0, 10)], W: [D8(2024, 0, 8)], M: [D8(2024, 0, 1)]});
    });

    test.each([
        ['throws', () => {
            throw new Error('1D listener broke');
        }],
        ['rejects', () => Promise.reject(new Error('1D listener broke'))],
    ])('a 1D listener that %s does not stop 1W or 1M, and the handler never rejects', async (name, bad) => {
        jest.useFakeTimers().setSystemTime(D8(2024, 0, 10) + 1000);
        const api = makeApi(days(D8(2024, 0, 1), D8(2024, 0, 11)));
        const dbit = connector(api);
        const seen = [];
        await dbit.subscribeBars(INSTRUMENT, '1D', bad);
        await dbit.subscribeBars(INSTRUMENT, '1W', (bar) => seen.push(['1W', bar.tick]));
        await dbit.subscribeBars(INSTRUMENT, '1M', (bar) => seen.push(['1M', bar.tick]));

        await expect(api.deliver(CHANNEL, update(D8(2024, 0, 10), 120))).resolves.toBeDefined();

        expect(seen).toEqual([['1W', D8(2024, 0, 8)], ['1M', D8(2024, 0, 1)]]);
        expect(dbit.log).toHaveBeenCalledWith('The 1D bar listener failed on a daily update.', expect.any(Error));
    });

    test.each([['reject'], ['error']])('a first read that fails (%s) mid-week: no one-day bar; the next update reads ' +
        'the days again and sends the whole week', async (mode) => {
        jest.useFakeTimers().setSystemTime(D8(2024, 0, 10) + 1000);   // Wednesday
        const api = makeApi(days(D8(2024, 0, 1), D8(2024, 0, 12)));
        api.failNext = [mode, mode];                                   // the first read and the first re-read
        const dbit = connector(api);
        const seen = [];
        await dbit.subscribeBars(INSTRUMENT, '1W', (bar) => seen.push(bar));

        await api.deliver(CHANNEL, update(D8(2024, 0, 10), 250));
        expect(seen).toEqual([]);
        expect(dbit.log).toHaveBeenCalledWith(expect.stringMatching(/^1W bar not sent: .* incomplete/));

        await api.deliver(CHANNEL, update(D8(2024, 0, 10), 260));
        // Monday i = 7, Tuesday i = 8, Wednesday's update
        expect(seen).toEqual([{tick: D8(2024, 0, 8), open: 107, high: 261, low: 106, close: 260, volume: 1}]);
    });

    test('a first read with no data mid-week sends no one-day bar', async () => {
        jest.useFakeTimers().setSystemTime(D8(2024, 0, 10) + 1000);
        const api = makeApi([]);
        const seen = [];
        await connector(api).subscribeBars(INSTRUMENT, '1W', (bar) => seen.push(bar));
        await api.deliver(CHANNEL, update(D8(2024, 0, 10), 250));
        expect(seen).toEqual([]);
    });

    test('a new week whose first update is Wednesday reads Monday and Tuesday first', async () => {
        jest.useFakeTimers().setSystemTime(D8(2024, 0, 12) + 1000);   // Friday of the week of 2024-01-08
        const api = makeApi(days(D8(2024, 0, 1), D8(2024, 0, 18)));
        const seen = [];
        await connector(api).subscribeBars(INSTRUMENT, '1W', (bar) => seen.push(bar));
        await api.deliver(CHANNEL, update(D8(2024, 0, 17), 500));
        // Monday 2024-01-15 i = 14, Tuesday i = 15, then Wednesday's update
        expect(seen).toEqual([{tick: D8(2024, 0, 15), open: 114, high: 501, low: 113, close: 500, volume: 1}]);
    });

    test('a day missed inside the week (a reconnect) is read before the bar is sent', async () => {
        jest.useFakeTimers().setSystemTime(D8(2024, 0, 9) + 1000);    // Tuesday
        const api = makeApi(days(D8(2024, 0, 1), D8(2024, 0, 12), {[D8(2024, 0, 10)]: {high: 900}}));
        const seen = [];
        await connector(api).subscribeBars(INSTRUMENT, '1W', (bar) => seen.push(bar));
        // Wednesday's updates were missed; Thursday's arrives
        await api.deliver(CHANNEL, update(D8(2024, 0, 11), 300));
        expect(seen).toEqual([{tick: D8(2024, 0, 8), open: 107, high: 900, low: 106, close: 300, volume: 1}]);
    });

    test('a daily update off the 08:00 UTC grid gives no bar and a log line', async () => {
        jest.useFakeTimers().setSystemTime(D8(2024, 0, 10) + 1000);
        const api = makeApi([]);
        const dbit = connector(api);
        const seen = [];
        await dbit.subscribeBars(INSTRUMENT, '1W', (bar) => seen.push(bar));
        await api.deliver(CHANNEL, update(Date.UTC(2024, 0, 10), 1));
        expect(seen).toEqual([]);
        expect(dbit.log).toHaveBeenCalledWith(expect.stringMatching(/^1W bar not sent: .* incomplete/));
    });

    test('other timeframes keep their own channel', async () => {
        const api = makeApi([]);
        await connector(api).subscribeBars(INSTRUMENT, '15', () => {});
        expect(api.subscribe).toHaveBeenCalledWith('private', `chart.trades.${INSTRUMENT}.15`);
    });
});
