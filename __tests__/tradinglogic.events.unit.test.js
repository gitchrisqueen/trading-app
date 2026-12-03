/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// T10 (issue #55): the injected clock and the serial event queue that let a backtest replay the real engine.

const f = require('./fixtures/candles');
const TradingLogic = require('../src/tradinglogic');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');
const {makeLogic, HTF, ITF, LTF, INSTRUMENT} = require('./fixtures/harness');

const tick = () => new Promise((resolve) => setImmediate(resolve));

function gate() {
    let release;
    const promise = new Promise((resolve) => {
        release = resolve;
    });
    return {promise, release};
}

function fakeClock(start) {
    return {
        t: start,
        now() {
            return this.t;
        }
    };
}

/** A TradingLogic on the fake connector with the harness timeframes and an injected clock. */
function clockedLogic(clock, options = {}) {
    const connector = new FakeDataConnector(options.connector || {});
    const tl = new TradingLogic(connector, false, Object.assign({clock: clock}, options.logic || {}));
    tl.HTF = HTF;
    tl.ITF = ITF;
    tl.LTF = LTF;
    tl.insturmentTimeframeMap = new Map([[HTF, INSTRUMENT], [ITF, INSTRUMENT], [LTF, INSTRUMENT]]);
    return {tl, connector};
}

let unhandled;
const onUnhandled = (reason) => unhandled.push(reason);
let errors;
let warnings;

beforeEach(() => {
    unhandled = [];
    process.on('unhandledRejection', onUnhandled);
    errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    warnings = jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
    await tick();
    process.removeListener('unhandledRejection', onUnhandled);
    errors.mockRestore();
    warnings.mockRestore();
    expect(unhandled).toEqual([]);
});

describe('injected clock', () => {
    test('defaults to the wall clock', () => {
        const {tl} = makeLogic();
        const before = Date.now();
        const now = tl.clock.now();
        expect(now).toBeGreaterThanOrEqual(before);
        expect(now).toBeLessThanOrEqual(Date.now());
    });

    test('a clock without now() is rejected', () => {
        expect(() => new TradingLogic(new FakeDataConnector(), false, {clock: {}}))
            .toThrow('options.clock must have a now() method');
    });

    test('getAPIBars windows follow the fake clock, not the wall clock', async () => {
        const clock = fakeClock(f.NOW);
        const {tl, connector} = clockedLogic(clock);
        const wall = jest.spyOn(Date, 'now');
        tl.barMap.set(LTF, new Map());
        await tl.getAPIBars(LTF);
        clock.t = f.NOW + 60 * f.MINUTE;
        await tl.getAPIBars(LTF);
        await tl.getAPIBars(LTF, f.T0, clock.t + f.MINUTE);
        const threeDays = 3 * 24 * 60 * f.MINUTE;
        expect(connector.callsTo('getBars').map((c) => c.args)).toEqual([
            [INSTRUMENT, f.NOW - threeDays, f.NOW, LTF],
            [INSTRUMENT, f.NOW + 60 * f.MINUTE - threeDays, f.NOW + 60 * f.MINUTE, LTF],
            // an explicit end is clamped to the clock's now
            [INSTRUMENT, f.T0, f.NOW + 60 * f.MINUTE, LTF]
        ]);
        expect(wall).not.toHaveBeenCalled();
        wall.mockRestore();
    });

    test('getBars clamps its default range to the clock', () => {
        const clock = fakeClock(f.TRADE[4].time);
        const {tl} = clockedLogic(clock);
        tl.barMap.set(LTF, new Map(f.TRADE.map((b) => [b.time, b])));
        expect(tl.getBars(LTF)).toEqual(f.TRADE.slice(0, 5));
        clock.t = f.TRADE[7].time;
        expect(tl.getBars(LTF)).toEqual(f.TRADE.slice(0, 8));
    });

    test('the bracket release grace period runs on the clock', async () => {
        const clock = fakeClock(f.NOW);
        const {tl} = clockedLogic(clock);
        tl.bracketReleaseGraceMs = 15000;
        tl.activeBracket = {uid: 'U', direction: 'buy', tradeSize: 10, state: 'working', idleSince: null};
        await tl.reconcileActiveBracket(new Map());
        expect(tl.activeBracket.idleSince).toBe(f.NOW);
        clock.t = f.NOW + 14999;
        await tl.reconcileActiveBracket(new Map());
        expect(tl.activeBracket).not.toBeNull();
        clock.t = f.NOW + 15000;
        await tl.reconcileActiveBracket(new Map());
        expect(tl.activeBracket).toBeNull();
    });
});

describe('serial event queue', () => {
    test('interleaved bar and order events run one at a time, in arrival order', async () => {
        const instruments = new Map([[INSTRUMENT, {volume: 1, open_interest: 1}]]);
        const {tl, connector} = clockedLogic(fakeClock(f.NOW), {connector: {instruments: instruments}});
        tl.insturmentTimeframeMap = new Map();
        await tl.init();

        const trace = [];
        let inside = 0;
        let maxInside = 0;
        const record = async (name) => {
            trace.push('enter ' + name);
            inside++;
            maxInside = Math.max(maxInside, inside);
            await tick();
            await tick();
            inside--;
            trace.push('exit ' + name);
        };
        jest.spyOn(tl, 'handleBarUpdate').mockImplementation((tf, data) => record(`bar:${tf}:${data.close}`));
        jest.spyOn(tl, 'handleOrderUpdates').mockImplementation((orders) => record(`order:${orders[0].n}`));

        const bar = (close) => ({status: 'ok', tick: f.NOW, open: 1, high: 2, low: 0, close: close});
        const results = [
            connector.emitBar(INSTRUMENT, LTF, bar(1)),
            connector.emitOrderUpdate(INSTRUMENT, [{n: 1}]),
            connector.emitBar(INSTRUMENT, HTF, bar(2)),
            connector.emitOrderUpdate(INSTRUMENT, [{n: 2}]),
            connector.emitBar(INSTRUMENT, LTF, bar(3))
        ];
        await tl.drain();
        expect(await Promise.all(results)).toEqual([true, true, true, true, true]);
        expect(maxInside).toBe(1);
        expect(trace).toEqual([
            'enter bar:1:1', 'exit bar:1:1',
            'enter order:1', 'exit order:1',
            'enter bar:15:2', 'exit bar:15:2',
            'enter order:2', 'exit order:2',
            'enter bar:1:3', 'exit bar:1:3'
        ]);
    });

    test('a handler that throws or rejects is logged with debug off, and the next event still runs', async () => {
        const {tl} = clockedLogic(fakeClock(f.NOW));
        const ran = [];
        const a = tl.enqueueEvent('syncThrow', () => {
            throw new Error('boom');
        });
        const b = tl.enqueueEvent('asyncReject', async () => {
            await tick();
            throw new Error('later');
        });
        const c = tl.enqueueEvent('ok', () => {
            ran.push('ok');
        });
        expect(await Promise.all([a, b, c])).toEqual([false, false, true]);
        expect(ran).toEqual(['ok']);
        expect(errors).toHaveBeenCalledTimes(2);
        expect(errors.mock.calls[0][0]).toMatch(/^\[TradingLogic\.js\] ERROR Event syncThrow failed: Error: boom/);
        expect(errors.mock.calls[1][0]).toMatch(/^\[TradingLogic\.js\] ERROR Event asyncReject failed: Error: later/);
    });

    test('a rejection that is not an Error is still logged', async () => {
        const {tl} = clockedLogic(fakeClock(f.NOW));
        await expect(tl.enqueueEvent('odd', () => Promise.reject(undefined))).resolves.toBe(false);
        expect(errors.mock.calls[0][0]).toBe('[TradingLogic.js] ERROR Event odd failed: undefined');
    });

    test('drain() resolves only when no handler runs and no event waits', async () => {
        const {tl} = clockedLogic(fakeClock(f.NOW));
        await expect(tl.drain()).resolves.toBeUndefined();

        const first = gate();
        const second = gate();
        tl.enqueueEvent('first', () => first.promise);
        tl.enqueueEvent('second', () => second.promise);
        let idle = false;
        const drained = tl.drain().then(() => {
            idle = true;
        });
        await tick();
        expect(idle).toBe(false);
        first.release();
        await tick();
        expect(idle).toBe(false);
        expect(tl.getEventQueueLength()).toBe(0);
        second.release();
        await drained;
        expect(idle).toBe(true);
    });

    test('a handler that enqueues and awaits an event does not deadlock; events keep arrival order', async () => {
        const {tl} = clockedLogic(fakeClock(f.NOW));
        const trace = [];
        // 'outer' starts at once (the queue is idle), so 'inner' is enqueued before 'after'
        const outer = tl.enqueueEvent('outer', async () => {
            trace.push('outer start');
            const inner = await tl.enqueueEvent('inner', () => {
                trace.push('inner');
            });
            trace.push(`outer end (inner returned ${inner})`);
        });
        tl.enqueueEvent('after', () => {
            trace.push('after');
        });
        await expect(outer).resolves.toBe(true);
        await tl.drain();
        expect(trace).toEqual(['outer start', 'outer end (inner returned undefined)', 'inner', 'after']);
    });

    test('drain() called inside a handler rejects instead of deadlocking', async () => {
        const {tl} = clockedLogic(fakeClock(f.NOW));
        await expect(tl.enqueueEvent('selfDrain', () => tl.drain())).resolves.toBe(false);
        expect(errors.mock.calls[0][0]).toMatch(/drain\(\) called from inside an event handler would deadlock/);
    });

    test('a queue longer than maxEventQueueLength warns once per overflow, and no event is dropped', async () => {
        const {tl} = clockedLogic(fakeClock(f.NOW), {logic: {maxEventQueueLength: 2}});
        const stuck = gate();
        const ran = [];
        const results = [tl.enqueueEvent('stuck', () => stuck.promise)];
        for (let i = 0; i < 4; i++) {
            results.push(tl.enqueueEvent('e' + i, () => {
                ran.push(i);
            }));
        }
        expect(tl.getEventQueueLength()).toBe(4);
        expect(warnings).toHaveBeenCalledTimes(1);
        expect(warnings.mock.calls[0][0]).toMatch(
            /Event queue has 3 waiting events \(limit 2\)\. A handler may be stuck\. Running: stuck\. Newest: e2/);
        stuck.release();
        expect(await Promise.all(results)).toEqual([true, true, true, true, true]);
        expect(ran).toEqual([0, 1, 2, 3]);

        // Back under the limit, a new overflow warns again
        const stuck2 = gate();
        tl.enqueueEvent('stuck2', () => stuck2.promise);
        for (let i = 0; i < 3; i++) {
            tl.enqueueEvent('f' + i, () => undefined);
        }
        expect(warnings).toHaveBeenCalledTimes(2);
        stuck2.release();
        await tl.drain();
    });

    test('the default queue limit is 100 and a non-positive option keeps it', () => {
        expect(clockedLogic(fakeClock(0)).tl.maxEventQueueLength).toBe(100);
        expect(clockedLogic(fakeClock(0), {logic: {maxEventQueueLength: 0}}).tl.maxEventQueueLength).toBe(100);
    });

    test('the stall limit defaults to 60 s and a non-positive option keeps it', () => {
        expect(clockedLogic(fakeClock(0)).tl.maxEventDurationMs).toBe(60000);
        expect(clockedLogic(fakeClock(0), {logic: {maxEventDurationMs: -1}}).tl.maxEventDurationMs).toBe(60000);
    });

    test('a handler running past maxEventDurationMs prints an error line per interval, and stops after it ends',
        async () => {
            jest.useFakeTimers({doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask']});
            try {
                const {tl} = clockedLogic(fakeClock(f.NOW), {logic: {maxEventDurationMs: 1000}});
                const stuck = gate();
                const result = tl.enqueueEvent('bar:1', () => stuck.promise);
                tl.enqueueEvent('orderUpdate', () => undefined);
                jest.advanceTimersByTime(999);
                expect(errors).not.toHaveBeenCalled();
                jest.advanceTimersByTime(1501);
                expect(errors.mock.calls.map((c) => c[0])).toEqual([
                    '[TradingLogic.js] ERROR Event bar:1 has been running for 1000 ms (limit 1000 ms).' +
                    ' 1 events are waiting behind it',
                    '[TradingLogic.js] ERROR Event bar:1 has been running for 2000 ms (limit 1000 ms).' +
                    ' 1 events are waiting behind it'
                ]);
                stuck.release();
                await expect(result).resolves.toBe(true);
                await tl.drain();
                jest.advanceTimersByTime(10000);
                expect(errors).toHaveBeenCalledTimes(2);
                expect(jest.getTimerCount()).toBe(0);
            } finally {
                jest.useRealTimers();
            }
        });

    test('an error that cannot be printed is still logged and the queue keeps running', async () => {
        const {tl} = clockedLogic(fakeClock(f.NOW));
        await expect(tl.enqueueEvent('weird', () => Promise.reject(Object.create(null)))).resolves.toBe(false);
        expect(errors.mock.calls[0][0]).toBe(
            '[TradingLogic.js] ERROR Event weird failed: (the error could not be printed)');
        await expect(tl.enqueueEvent('next', () => undefined)).resolves.toBe(true);
    });
});

describe('bar events keep managing open orders when part of the event fails', () => {
    function ltfLogic() {
        const {tl, connector} = clockedLogic(fakeClock(f.NOW));
        tl.barMap.set(LTF, new Map(f.TRADE.map((b) => [b.time, b])));
        const handleOpenOrders = jest.spyOn(tl, 'handleOpenOrders').mockResolvedValue(undefined);
        return {tl, connector, handleOpenOrders};
    }
    const newBar = {status: 'ok', tick: f.TRADE[12].time + f.MINUTE, open: 1, high: 2, low: 0, close: 1};

    test('an assessment error on a new LTF bar still polls open orders, and the event reports failure', async () => {
        const {tl, handleOpenOrders} = ltfLogic();
        jest.spyOn(tl, 'placeQueuedBracketOrders').mockResolvedValue(undefined);
        jest.spyOn(tl, 'assessTimeFrame').mockImplementation(() => undefined);
        jest.spyOn(tl, 'determineByTimeFrame').mockImplementation(() => {
            throw new Error('Trend is not known');
        });
        await expect(tl.enqueueEvent('bar:1', () => tl.handleBarUpdate(LTF, newBar))).resolves.toBe(false);
        expect(handleOpenOrders).toHaveBeenCalledTimes(1);
        expect(errors.mock.calls[0][0]).toMatch(/ERROR Event bar:1 failed: Error: Trend is not known/);
    });

    test('a failed placeQueuedBracketOrders still assesses and polls open orders; its error is the one reported',
        async () => {
            const {tl, handleOpenOrders} = ltfLogic();
            jest.spyOn(tl, 'placeQueuedBracketOrders').mockRejectedValue(new Error('place failed'));
            const assess = jest.spyOn(tl, 'assessTimeFrame').mockImplementation(() => undefined);
            jest.spyOn(tl, 'determineByTimeFrame').mockImplementation(() => {
                throw new Error('Trend is not known');
            });
            await expect(tl.enqueueEvent('bar:1', () => tl.handleBarUpdate(LTF, newBar))).resolves.toBe(false);
            expect(assess).toHaveBeenCalledWith(LTF);
            expect(handleOpenOrders).toHaveBeenCalledTimes(1);
            expect(errors).toHaveBeenCalledTimes(1);
            expect(errors.mock.calls[0][0]).toMatch(/ERROR Event bar:1 failed: Error: place failed/);
        });

    test('when the assessment and handleOpenOrders both fail, both errors are logged', async () => {
        const {tl, handleOpenOrders} = ltfLogic();
        handleOpenOrders.mockRejectedValue(new Error('poll failed'));
        jest.spyOn(tl, 'placeQueuedBracketOrders').mockResolvedValue(undefined);
        jest.spyOn(tl, 'assessTimeFrame').mockImplementation(() => undefined);
        jest.spyOn(tl, 'determineByTimeFrame').mockImplementation(() => {
            throw new Error('Trend is not known');
        });
        await expect(tl.enqueueEvent('bar:1', () => tl.handleBarUpdate(LTF, newBar))).resolves.toBe(false);
        expect(errors.mock.calls.map((c) => c[0].split('\n')[0])).toEqual([
            '[TradingLogic.js] ERROR Event bar:1: handleOpenOrders also failed: Error: poll failed',
            '[TradingLogic.js] ERROR Event bar:1 failed: Error: Trend is not known'
        ]);
    });

    test('when only handleOpenOrders fails, its error is the one reported', async () => {
        const {tl, handleOpenOrders} = ltfLogic();
        handleOpenOrders.mockRejectedValue(new Error('poll failed'));
        jest.spyOn(tl, 'placeQueuedBracketOrders').mockResolvedValue(undefined);
        jest.spyOn(tl, 'assessTimeFrame').mockImplementation(() => undefined);
        jest.spyOn(tl, 'determineByTimeFrame').mockImplementation(() => undefined);
        await expect(tl.enqueueEvent('bar:1', () => tl.handleBarUpdate(LTF, newBar))).resolves.toBe(false);
        expect(errors).toHaveBeenCalledTimes(1);
        expect(errors.mock.calls[0][0]).toMatch(/ERROR Event bar:1 failed: Error: poll failed/);
    });
});

describe('init through the queue', () => {
    function initLogic() {
        const instruments = new Map([[INSTRUMENT, {volume: 1, open_interest: 1}]]);
        const bars = {
            [`${INSTRUMENT}|${HTF}`]: f.CURVE,
            [`${INSTRUMENT}|${ITF}`]: f.TREND.up,
            [`${INSTRUMENT}|${LTF}`]: f.TRADE
        };
        const made = clockedLogic(fakeClock(f.NOW), {connector: {instruments: instruments, bars: bars}});
        made.tl.insturmentTimeframeMap = new Map();
        return made;
    }

    test('the start-up reconcile, bar loads and assessments are queued events, in order', async () => {
        const {tl} = initLogic();
        const types = [];
        const enqueue = tl.enqueueEvent.bind(tl);
        jest.spyOn(tl, 'enqueueEvent').mockImplementation((type, handler) => {
            types.push(type);
            return enqueue(type, handler);
        });
        await tl.init();
        expect(types).toEqual(['startupReconcile',
            `startupLoadBars:${HTF}`, `startupAssess:${HTF}`,
            `startupLoadBars:${ITF}`, `startupAssess:${ITF}`,
            `startupLoadBars:${LTF}`, `startupAssess:${LTF}`]);
        expect(tl.getTrend()).toBe('Uptrend');
    });

    test('an order update during start-up waits until the bar load in progress has finished', async () => {
        const {tl, connector} = initLogic();
        const load = gate();
        const getBars = connector.getBars.bind(connector);
        connector.getBars = async function () {
            await load.promise;
            return getBars(...arguments);
        };
        const trace = [];
        jest.spyOn(tl, 'handleOrderUpdates').mockImplementation(async () => {
            trace.push(`order sees ${tl.barMap.get(HTF).size} HTF bars`);
        });
        const started = tl.init();
        await tick();
        await tick();
        const update = connector.emitOrderUpdate(INSTRUMENT, []);
        await tick();
        expect(trace).toEqual([]);
        load.release();
        await started;
        await update;
        expect(trace).toEqual([`order sees ${f.CURVE.length} HTF bars`]);
    });

    test('a failed start-up reconcile does not stop init and is named in one closing error line', async () => {
        const {tl, connector} = initLogic();
        jest.spyOn(tl, 'handleOpenOrders').mockRejectedValueOnce(new Error('exchange timeout'));
        await expect(tl.init()).resolves.toBeUndefined();
        expect(errors.mock.calls.map((c) => c[0].split('\n')[0])).toEqual([
            '[TradingLogic.js] ERROR Event startupReconcile failed: Error: exchange timeout',
            '[TradingLogic.js] ERROR Startup finished with failed events: startupReconcile.' +
            ' The engine is running; each failure is logged above'
        ]);
        expect(connector.callsTo('subscribeBars').length).toBe(3);
    });

    test('a failed bar load still stops init, as before the queue', async () => {
        const {tl, connector} = initLogic();
        connector.getBars = async () => {
            throw new Error('network down');
        };
        await expect(tl.init()).rejects.toThrow(`Loading bars for timeframe ${HTF} failed`);
        expect(errors.mock.calls[0][0]).toMatch(/ERROR Event startupLoadBars:15 failed: Error: network down/);
        expect(connector.callsTo('subscribeBars')).toEqual([]);
    });
});
