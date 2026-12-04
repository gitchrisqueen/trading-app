/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Tests for the backtest run loop (src/backtest/runner.js) and the historical connector
 * (src/backtest/historicalconnector.js), issue #57. Synthetic candles only, no network, no files.
 */

const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest, resolveTimeframes, warmupStart, ENGINE_WARMUP_DAYS} = require('../src/backtest/runner');
const {LookaheadError} = require('../src/backtest/aggregator');
const {HoldoutError} = require('../src/backtest/holdout');
const TradingLogic = require('../src/tradinglogic');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');
const {
    MINUTE, TIMEFRAMES, INSTRUMENT, T0, PathBuilder, scenario, warmupSentinel, toStore, scenarioStore,
} = require('./fixtures/backtest-scenario');

const DAY = 24 * 60 * MINUTE;
const TF_LIST = [TIMEFRAMES.HTF, TIMEFRAMES.ITF, TIMEFRAMES.LTF];

function connectorFor(store, replayFrom, extra = {}) {
    return new HistoricalDataConnector(Object.assign({
        instrument: INSTRUMENT, timeframes: TF_LIST, replayFrom: replayFrom, store: store,
    }, extra));
}

/**
 * A stand-in engine with the same public surface as TradingLogic (init, drain), for tests of the loop itself.
 * It subscribes like the real engine and logs every event it receives with the clock and price it sees.
 */
class RecordingEngine {
    constructor(connector, {onBar, onOrders} = {}) {
        this.c = connector;
        this.log = [];
        this.onBar = onBar || (() => {});
        this.onOrders = onOrders || (() => {});
        this.pending = Promise.resolve();
    }

    _run(fn) {
        this.pending = this.pending.then(fn);
        return this.pending;
    }

    async init() {
        await this.c.init();
        await this.c.subscribeOrderUpdates(INSTRUMENT, (orders) => this._run(async () => {
            this.log.push({event: 'orders', now: this.c.clock.now(), price: this.c.getCurrentPriceStored(INSTRUMENT),
                states: orders.map(o => `${o.label}:${o.order_state}`)});
            await this.onOrders(orders, this);
        }));
        for (const tf of [this.HTF, this.ITF, this.LTF]) {
            const bars = await this.c.getBars(INSTRUMENT, this.c.dataStart, this.c.clock.now(), tf);
            this.log.push({event: 'load', tf: tf, now: this.c.clock.now(), times: bars.map(b => b.time)});
            await this.c.subscribeBars(INSTRUMENT, tf, (bar) => this._run(async () => {
                this.log.push({event: 'bar', tf: tf, now: this.c.clock.now(),
                    price: this.c.getCurrentPriceStored(INSTRUMENT), tick: bar.tick});
                await this.onBar(tf, bar, this);
            }));
        }
    }

    drain() {
        return this.pending;
    }
}

function flatBars(start, n, price = 100) {
    const p = new PathBuilder(start, price);
    for (let i = 0; i < n; i++) {
        // Alternate up and down so every bar has a distinct close
        p.bar(price, price + 1, price - 1, i % 2 ? price + 0.5 : price);
    }
    return p.bars;
}

describe('timeframe presets and warm-up arithmetic', () => {
    test('the default preset is Daily / 60 / 15', () => {
        expect(resolveTimeframes()).toEqual({HTF: '1D', ITF: 60, LTF: 15});
        expect(resolveTimeframes('hourly')).toEqual({HTF: 60, ITF: 15, LTF: 5});
        expect(resolveTimeframes({HTF: 15, ITF: 5, LTF: 1})).toEqual({HTF: 15, ITF: 5, LTF: 1});
    });

    test.each([[{HTF: '2W', ITF: '1D', LTF: 60}], [{HTF: 5, ITF: 15, LTF: 1}], [{HTF: 15, ITF: 5}]])('refuses %j',
        (tf) => {
            expect(() => resolveTimeframes(tf)).toThrow();
        });

    test('timeframe values map to minutes; one week and one calendar month are accepted (#155)', () => {
        const m = HistoricalDataConnector.timeframeMinutes;
        expect([m(15), m('15'), m('1H'), m('1D'), m('1d')]).toEqual([15, 15, 60, 60 * 24, 60 * 24]);
        expect([m('1W'), m('1w'), m('1M')]).toEqual([7 * 1440, 7 * 1440, 30 * 1440]);
        expect(['1M', '1m', ' 1M '].map(HistoricalDataConnector.isCalendarMonth)).toEqual([true, true, true]);
        expect([43200, '30D', '1W'].map(HistoricalDataConnector.isCalendarMonth)).toEqual([false, false, false]);
        expect(() => m('2W')).toThrow(RangeError);
        expect(() => m('3M')).toThrow(RangeError);
        expect(() => m(0)).toThrow(RangeError);
    });

    test('daily warm-up starts 93 days back, on the 08:00 UTC daily boundary', () => {
        const replayFrom = Date.UTC(2024, 5, 1, 12, 0);
        const start = warmupStart(replayFrom, resolveTimeframes('daily'));
        expect(start).toBe(Date.UTC(2024, 1, 29, 8, 0));
        expect(replayFrom - start).toBeGreaterThanOrEqual(ENGINE_WARMUP_DAYS.HTF * DAY);
        expect(replayFrom - start).toBeLessThan((ENGINE_WARMUP_DAYS.HTF + 1) * DAY);
    });
});

describe('HistoricalDataConnector', () => {
    const {store, replayFrom} = scenarioStore();

    test('the venue config sets the Deribit daily offset', () => {
        expect(HistoricalDataConnector.VENUES.deribit.barOffsetsMinutes[1440]).toBe(480);
        const bars = [];
        const start = Date.UTC(2024, 0, 9, 8, 0);
        for (let i = 0; i < 2 * 1440; i++) {
            bars.push({time: start + i * MINUTE, open: 100, high: 101, low: 99, close: 100, volume: 1});
        }
        const c = new HistoricalDataConnector({instrument: INSTRUMENT, timeframes: ['1D', 60, 15],
            replayFrom: start + 2 * DAY, store: toStore(bars)});
        return c.getBars(INSTRUMENT, start, start + 2 * DAY, '1D').then((daily) => {
            expect(daily.map(b => b.time)).toEqual([start, start + DAY]);
        });
    });

    test('getBars returns only bars closed at the simulated time, as plain objects', async () => {
        const c = connectorFor(store, replayFrom);
        const now = c.clock.now();
        expect(now).toBe(replayFrom);
        for (const tf of TF_LIST) {
            const bars = await c.getBars(INSTRUMENT, now - 60 * MINUTE, now, tf);
            expect(bars.length).toBeGreaterThan(0);
            for (const b of bars) {
                expect(b.time + tf * MINUTE).toBeLessThanOrEqual(now);
                expect(Object.isFrozen(b)).toBe(false);
                expect(Object.keys(b).sort()).toEqual(['close', 'high', 'low', 'open', 'time', 'volume']);
            }
        }
    });

    test('a stop inside the window is inclusive', async () => {
        const c = connectorFor(store, replayFrom);
        const lastClosed = Math.floor(replayFrom / (5 * MINUTE)) * 5 * MINUTE - 5 * MINUTE;
        const bars = await c.getBars(INSTRUMENT, replayFrom - 60 * MINUTE, lastClosed, 5);
        expect(bars[bars.length - 1].time).toBe(lastClosed);
    });

    test('a read past the simulated time surfaces the LookaheadError and records it', async () => {
        const c = connectorFor(store, replayFrom);
        await expect(c.getBars(INSTRUMENT, replayFrom - 60 * MINUTE, replayFrom + MINUTE, 1))
            .rejects.toBeInstanceOf(LookaheadError);
        expect(c.fatalError).toBeInstanceOf(LookaheadError);
    });

    test('a read before the first stored bar is a WarmupError', async () => {
        const c = connectorFor(toStore(scenario().bars), replayFrom);
        await expect(c.getBars(INSTRUMENT, T0 - MINUTE, replayFrom, 15))
            .rejects.toBeInstanceOf(HistoricalDataConnector.WarmupError);
        expect(c.fatalError.name).toBe('WarmupError');
    });

    test.each([
        ['an unknown instrument', (c) => c.getBars('ETH-PERPETUAL', T0, replayFrom, 1)],
        ['an unknown timeframe', (c) => c.getBars(INSTRUMENT, T0, replayFrom, 60)],
        ['a subscription to an unknown timeframe', (c) => c.subscribeBars(INSTRUMENT, 60, () => {})],
    ])('%s is refused and recorded', async (name, call) => {
        const c = connectorFor(store, replayFrom);
        await expect(call(c)).rejects.toThrow(/not (replayed|configured)/);
        expect(c.fatalError).not.toBeNull();
    });

    test('price and account read-outs never use a later close than the connector price', async () => {
        const c = connectorFor(store, replayFrom);
        const lastWarmup = store.close[c.replayStartIndex - 1];
        expect(c.getCurrentPriceStored(INSTRUMENT)).toBe(lastWarmup);
        expect(c.getCurrentPriceStored('ETH-PERPETUAL')).toBe(0);
        await c.placeOrder(INSTRUMENT, 'buy_market', 10, 0, 'x|entry');
        const bar = c.barAt(c.replayStartIndex);
        c.processBar(bar);
        // The broker has seen bar t; the engine has not reached bar t's close yet (step c).
        expect(c.broker.getCurrentPriceStored(INSTRUMENT)).toBe(bar.close);
        expect(c.getCurrentPriceStored(INSTRUMENT)).toBe(lastWarmup);
        const pos = c.getPosition();
        const avg = pos.average_price;
        expect(pos.floating_profit_loss).toBeCloseTo(10 * (1 / avg - 1 / lastWarmup), 12);
        expect(c.getAccountTotalBTC()).toBeCloseTo(c.broker.getEquityBTC() + pos.floating_profit_loss, 12);
        c.closeBar(bar);
        expect(c.getCurrentPriceStored(INSTRUMENT)).toBe(bar.close);
        expect(c.getPosition().floating_profit_loss).toBeCloseTo(10 * (1 / avg - 1 / bar.close), 12);
    });

    test('session and metadata calls match the live connector shapes', async () => {
        const c = connectorFor(store, replayFrom);
        await c.init();
        expect(c.isLoggedIn()).toBe(true);
        expect([...c.getInstruments().keys()]).toEqual([INSTRUMENT]);
        expect(c.getOrderTypes().buylimit).toBe('buy_limit');
        await c.setupPositionSubscriptions(INSTRUMENT);
        expect(c.getPosition().size).toBe(0);
        expect(c.getPosition().floating_profit_loss).toBe(0);
        await expect(c.getOpenOrders(INSTRUMENT)).resolves.toEqual({result: []});
        await expect(c.setupPositionSubscriptions('ETH-PERPETUAL')).rejects.toThrow(/not replayed/);
    });

    test('order calls are delegated to the broker and recorded with the simulated time', async () => {
        const c = connectorFor(store, replayFrom);
        await c.placeOrder(INSTRUMENT, 'sell_stop_market', 10, 90, 'u|stop', true);
        const id = (await c.getOpenOrders(INSTRUMENT)).result[0].order_id;
        await c.editStopOrder(id, 10, 91);
        await c.cancelByLabel('u|stop');
        await c.closeOpenPosition(INSTRUMENT);
        expect(c.requests.map(r => [r.time, r.method])).toEqual([
            [replayFrom, 'placeOrder'], [replayFrom, 'editStopOrder'], [replayFrom, 'cancelByLabel'],
            [replayFrom, 'closeOpenPosition'],
        ]);
        expect((await c.getOpenOrders(INSTRUMENT)).result).toEqual([]);
    });

    test('a repeated market close before the next bar sends no second order', async () => {
        const c = connectorFor(store, replayFrom);
        const updates = [];
        await c.subscribeOrderUpdates(INSTRUMENT, async (orders) => {
            updates.push(...orders.map(o => `${o.label}:${o.order_state}`));
            // Like the engine while a position is unprotected: every update asks for the position to be closed
            if (c.getPosition().size !== 0) {
                await c.closeOpenPosition(INSTRUMENT);
            }
        });
        await c.placeOrder(INSTRUMENT, 'buy_market', 10, 0, 'u|entry');
        c.processBar(c.barAt(c.replayStartIndex));
        await c.deliverOrderUpdates();
        // Both entry updates arrive after the fill, so the first asked for a close; the second update and the
        // close's own update asked again, and those were not sent
        expect(c.requests.filter(r => r.method === 'closeOpenPosition').map(r => r.args)).toEqual([
            [INSTRUMENT], [INSTRUMENT, 'already pending'], [INSTRUMENT, 'already pending'],
        ]);
        expect(updates).toEqual(['u|entry:open', 'u|entry:filled', 'close_position:open']);
        c.closeBar(c.barAt(c.replayStartIndex));
        c.processBar(c.barAt(c.replayStartIndex + 1));
        await c.deliverOrderUpdates();
        expect(c.getPosition().size).toBe(0);
        expect(c.broker.getLedger().filter(e => e.type === 'fill').map(e => e.label)).toEqual(['u|entry',
            'close_position']);
        await expect(c.closeOpenPosition('ETH-PERPETUAL')).rejects.toThrow(/not replayed/);
    });

    test.each([
        ['no instrument config', {instrument: 'ETH-PERPETUAL'}, /not listed/],
        ['no timeframes', {timeframes: []}, /timeframes/],
        ['replayFrom off the minute', {replayFrom: T0 + 1}, /whole minute/],
        ['no data', {store: undefined}, /options.store or options.data/],
        ['a go/no-go read from a raw store', {holdout: {purpose: 'gonogo', approvalId: 'x'}}, /options.data/],
    ])('construction refuses %s', (name, override, message) => {
        expect(() => new HistoricalDataConnector(Object.assign({
            instrument: INSTRUMENT, timeframes: TF_LIST, replayFrom: replayFrom, store: store,
        }, override))).toThrow(message);
    });
});

describe('holdout', () => {
    const HOLDOUT = Date.UTC(2025, 11, 1);

    test('a store that reaches into the holdout is refused with the guard error', () => {
        const bars = flatBars(HOLDOUT - 10 * MINUTE, 20);
        expect(() => connectorFor(toStore(bars), HOLDOUT - 5 * MINUTE)).toThrow(HoldoutError);
        try {
            connectorFor(toStore(bars), HOLDOUT - 5 * MINUTE);
        } catch (e) {
            expect(e.code).toBe('HOLDOUT_LOCKED');
        }
    });

    test('a store that ends exactly at the holdout start is allowed', () => {
        const bars = flatBars(HOLDOUT - 10 * MINUTE, 10);
        expect(() => connectorFor(toStore(bars), HOLDOUT - 5 * MINUTE)).not.toThrow();
    });

    test('a load from disk is refused before any file is opened', () => {
        expect(() => new HistoricalDataConnector({
            instrument: INSTRUMENT, timeframes: TF_LIST, replayFrom: HOLDOUT,
            data: {manifestPath: 'no/such/manifest.json', from: HOLDOUT - DAY, to: HOLDOUT + DAY},
        })).toThrow(HoldoutError);
    });

    test('a go/no-go purpose without an approval id is refused', () => {
        expect(() => HistoricalDataConnector.loadHistory({
            manifestPath: 'no/such/manifest.json', from: HOLDOUT - DAY, to: HOLDOUT + DAY,
            holdout: {purpose: 'gonogo'},
        })).toThrow(expect.objectContaining({code: 'NO_APPROVAL'}));
    });
});

describe('run loop', () => {
    test('event order within a bar: fills, then price and clock, then bars highest timeframe first', async () => {
        const start = T0;
        const bars = flatBars(start, 30);
        const c = connectorFor(toStore(bars), start + 15 * MINUTE);
        let engine;
        await runBacktest({
            connector: c, timeframes: TIMEFRAMES, replayTo: start + 16 * MINUTE,
            engineFactory: (cn) => {
                engine = new RecordingEngine(cn);
                // An order resting before bar 15 (placed during init), so bar 15 fills it
                const init = engine.init.bind(engine);
                engine.init = async () => {
                    await init();
                    await cn.placeOrder(INSTRUMENT, 'buy_market', 10, 0, 'u|entry');
                };
                return engine;
            },
        });
        const t = start + 15 * MINUTE;
        const replay = engine.log.filter(e => e.event !== 'load' && e.now >= t);
        expect(replay.map(e => [e.event, e.tf, e.now - t, e.tick])).toEqual([
            // The update for the order placed in init is delivered before the first replayed bar
            ['orders', undefined, 0, undefined],
            // (a) and (b): bar 15 fills it; the fill is delivered while the clock is still at bar 15's open
            ['orders', undefined, 0, undefined],
            // (c) and (d): bar 15 (00:15 to 00:16) closes the 1m bar only
            ['bar', 1, MINUTE, t],
        ]);
        expect(replay[0].states).toEqual(['u|entry:open']);
        expect(replay[1].states).toEqual(['u|entry:filled']);
        // During (b) the price is still the previous close; at (d) it is bar 15's close
        expect(replay[1].price).toBe(bars[14].close);
        expect(replay[2].price).toBe(bars[15].close);
    });

    test('at a timeframe boundary every closed timeframe fires, highest first, at the bar end', async () => {
        const bars = flatBars(T0, 31);
        const c = connectorFor(toStore(bars), T0 + 29 * MINUTE);
        let engine;
        await runBacktest({connector: c, timeframes: TIMEFRAMES,
            engineFactory: (cn) => (engine = new RecordingEngine(cn))});
        const boundary = T0 + 30 * MINUTE;
        const fired = engine.log.filter(e => e.event === 'bar' && e.now === boundary);
        expect(fired.map(e => [e.tf, e.tick])).toEqual([
            [15, T0 + 15 * MINUTE], [5, T0 + 25 * MINUTE], [1, T0 + 29 * MINUTE],
        ]);
        // init saw only bars closed at replayFrom
        for (const load of engine.log.filter(e => e.event === 'load')) {
            expect(Math.max(...load.times) + load.tf * MINUTE).toBeLessThanOrEqual(T0 + 29 * MINUTE);
        }
    });

    test('a gap fires the bars that closed during it at the start of the next bar', async () => {
        const bars = flatBars(T0, 12).concat(flatBars(T0 + 20 * MINUTE, 3));
        const c = connectorFor(toStore(bars), T0 + 10 * MINUTE);
        let engine;
        await runBacktest({connector: c, timeframes: TIMEFRAMES,
            engineFactory: (cn) => (engine = new RecordingEngine(cn))});
        const atGap = engine.log.filter(e => e.event === 'bar' && e.now === T0 + 20 * MINUTE);
        // The 5m bucket 10:00-15:00 has two minutes (10, 11); it closes during the gap
        // and the 15m bucket 00:00-15:00 (minutes 0 to 11) closes during it too
        expect(atGap.map(e => [e.tf, e.tick])).toEqual([[15, T0], [5, T0 + 10 * MINUTE]]);
    });

    test('an order placed during bar t fills on bar t+1 at the earliest', async () => {
        const p = new PathBuilder(T0, 100);
        p.ramp(110, 20);
        const c = connectorFor(toStore(p.bars), T0 + 10 * MINUTE);
        const placedAt = [];
        await runBacktest({
            connector: c, timeframes: TIMEFRAMES,
            engineFactory: (cn) => new RecordingEngine(cn, {
                onBar: async (tf, bar, eng) => {
                    if (tf !== 1 || placedAt.length) {
                        return;
                    }
                    // A buy limit far above the market: marketable at once, but still only from the next bar
                    placedAt.push({tick: bar.tick, now: cn.clock.now()});
                    await cn.placeOrder(INSTRUMENT, 'buy_limit', 10, 200, 'u|entry');
                },
            }),
        });
        const fills = c.broker.getLedger().filter(e => e.type === 'fill');
        expect(fills).toHaveLength(1);
        expect(placedAt[0].tick).toBe(T0 + 10 * MINUTE);
        expect(fills[0].time).toBe(placedAt[0].tick + MINUTE);
    });

    test('the run stops on a lookahead error even when the engine catches it', async () => {
        const bars = flatBars(T0, 20);
        const c = connectorFor(toStore(bars), T0 + 10 * MINUTE);
        await expect(runBacktest({
            connector: c, timeframes: TIMEFRAMES,
            engineFactory: (cn) => new RecordingEngine(cn, {
                onBar: async () => {
                    await cn.getBars(INSTRUMENT, T0, cn.clock.now() + MINUTE, 1).catch(() => []);
                },
            }),
        })).rejects.toBeInstanceOf(LookaheadError);
    });
});

describe('the real TradingLogic', () => {
    async function runScenario(store, replayFrom, extra = {}) {
        const c = connectorFor(store, replayFrom, {trace: true});
        // The scenario was built under the pre-T22 context rules, which it exercises end to end (a sell bracket
        // follows the exit). They are selected here, in a backtest, where they are allowed.
        const result = await runBacktest(Object.assign({connector: c, timeframes: TIMEFRAMES,
            params: Object.assign({contextRules: 'legacy'}, ZONE_LINE_EXITS)}, extra));
        return {c, result};
    }

    test('the engine is built with the connector clock and its init windows match ENGINE_WARMUP_DAYS', async () => {
        const {store, replayFrom} = scenarioStore();
        const c = connectorFor(store, replayFrom);
        const getBars = jest.spyOn(c, 'getBars');
        let engine;
        await runBacktest({connector: c, timeframes: TIMEFRAMES, replayTo: replayFrom, engineFactory: (cn) => {
            engine = new TradingLogic(cn, false, {clock: cn.clock});
            return engine;
        }});
        expect(engine.clock).toBe(c.clock);
        const earliest = {};
        for (const [, start, , tf] of getBars.mock.calls) {
            earliest[tf] = Math.min(earliest[tf] === undefined ? Infinity : earliest[tf], start);
        }
        expect(replayFrom - earliest[TIMEFRAMES.HTF]).toBe(ENGINE_WARMUP_DAYS.HTF * DAY);
        expect(replayFrom - earliest[TIMEFRAMES.ITF]).toBe(ENGINE_WARMUP_DAYS.ITF * DAY);
        expect(replayFrom - earliest[TIMEFRAMES.LTF]).toBe(ENGINE_WARMUP_DAYS.LTF * DAY);
    });

    test('the default engine is a backtest engine and gets the run\'s params (T19)', async () => {
        const {store, replayFrom} = scenarioStore();
        const c = connectorFor(store, replayFrom);
        const result = await runBacktest({connector: c, timeframes: TIMEFRAMES, replayTo: replayFrom,
            params: {zoneDetection: 'legacy'}});
        expect(result.engine.isBacktest).toBe(true);
        expect(result.engine.params.zoneDetection).toBe('legacy');
        // The legacy detection ran: its bases are plain bar arrays with no detected type
        const ltf = [...result.engine.baseMap.get(TIMEFRAMES.LTF).values()];
        expect(ltf.length).toBeGreaterThan(0);
        expect(ltf.every((z) => z.zoneType === undefined)).toBe(true);
    });

    test('warm-up data that starts one minute late fails the run with a WarmupError', async () => {
        const s = scenario();
        // The engine asks for HTF bars from exactly 93 days before the replay; the data starts one minute after
        const late = Object.assign(warmupSentinel(s.replayFrom),
            {time: s.replayFrom - ENGINE_WARMUP_DAYS.HTF * DAY + MINUTE});
        const c = connectorFor(toStore([late].concat(s.bars)), s.replayFrom);
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await expect(runBacktest({connector: c, timeframes: TIMEFRAMES}))
                .rejects.toThrow(/Loading bars for timeframe 15 failed/);
            expect(c.fatalError).toBeInstanceOf(HistoricalDataConnector.WarmupError);
            expect(c.fatalError.message).toMatch(/Warm-up data too short for timeframe 15/);
        } finally {
            spy.mockRestore();
        }
    });

    test('end to end: a demand zone leads to a queued entry, a fill, protective legs and an exit', async () => {
        const {store, replayFrom} = scenarioStore();
        const {c, result} = await runScenario(store, replayFrom);
        // The uid carries the first-bar times (seconds) of the target zone (supply base, 13 bars before the replay)
        // and the entry zone (demand base, 5 bars before). The stop is the demand distal line 99.5, the lowest
        // wick of the base (bodies 100 to 101, wicks half a point beyond): T19 moved it from the body (100)
        const uid = `S:99.5|E:101|T:107|${(replayFrom - 13 * MINUTE) / 1000}|${(replayFrom - 5 * MINUTE) / 1000}`;
        const req = result.requests.map(r => [r.time - replayFrom, r.method, ...r.args]);
        // Size (T18), by hand: equity 1 BTC, riskPct 1%, so risk 0.01 BTC. Entry 101, stop 99.5 (T19): 1.5 points.
        // Costs: stop slippage 2 ticks x 0.5 = 1.0, so the stop fills at 98.5; taker fee 0.00035 (the legacy config
        // rate). Loss per USD = (1/98.5 - 1/101) + 0.00035 / 98.5 = 0.00025129 + 0.00000355 = 0.00025485 BTC.
        // 0.01 / 0.00025485 = 39.24 USD, below the 3x cap (307.5 USD), rounded down to the 10 USD step: 30
        const SIZE = 30;
        expect(req.slice(0, 6)).toEqual([
            // Queued at init, placed after the first replayed bar closes at 102.5 (within a third of the reward)
            [MINUTE, 'placeOrder', INSTRUMENT, 'buy_limit', SIZE, 101, uid + '|entry', false],
            // The entry filled on bar 3 (low 100.5 trades through 101); legs placed on delivery of the fill
            [3 * MINUTE, 'placeOrder', INSTRUMENT, 'sell_stop_market', SIZE, 99.5, uid + '|stop', true],
            [3 * MINUTE, 'placeOrder', INSTRUMENT, 'sell_limit', SIZE, 107, uid + '|target', true],
            // The target filled on bar 4 (high 108); the engine cancels the rest of the bracket
            [4 * MINUTE, 'cancelByLabel', uid + '|stop'],
            [4 * MINUTE, 'cancelByLabel', uid + '|target'],
            [4 * MINUTE, 'cancelByLabel', uid + '|entry'],
        ]);
        const fills = result.ledger.filter(e => e.type === 'fill')
            .map(e => [e.time - replayFrom, e.label, e.direction, e.price, e.amount, e.liquidity, e.position]);
        expect(fills).toEqual([
            [3 * MINUTE, uid + '|entry', 'buy', 101, SIZE, 'maker', SIZE],
            [4 * MINUTE, uid + '|target', 'sell', 107, SIZE, 'maker', 0],
        ]);
        // Inverse P&L: SIZE USD x (1/101 - 1/107) BTC; fees at the maker rate on each fill
        const target = result.ledger.find(e => e.type === 'fill' && e.label === uid + '|target');
        expect(target.realized_pnl).toBeCloseTo(SIZE * (1 / 101 - 1 / 107), 15);
        const fees = 0.00015 * SIZE / 101 + 0.00015 * SIZE / 107;
        expect(result.account.equity_btc).toBeCloseTo(1 + SIZE * (1 / 101 - 1 / 107) - fees, 15);
        expect(result.barsReplayed).toBe(5);
        expect(c.fatalError).toBeNull();
        // The default engine factory marks the run as a backtest
        expect(result.engine.runMode).toBe('backtest');
    });

    test('A/B: sizingMode legacy runs in a backtest and gives the pre-T18 size of 10', async () => {
        const {store, replayFrom} = scenarioStore();
        const engineFactory = (cn) => new TradingLogic(cn, false,
            {clock: cn.clock, backtest: true, params: Object.assign({sizingMode: 'legacy'}, ZONE_LINE_EXITS)});
        const {result} = await runScenario(store, replayFrom, {engineFactory});
        // Legacy, by hand: risk 1 point is capped at the 0.5 tick, 0.5 / 10 = 0.05 ticks. 2% of 1 BTC x 102.5 =
        // $2.05. floor(2.05 / (0.05 x 10)) = floor(4.1) = 4, rounded UP to the multiple of 10 = 10. Multiplier 1
        const entry = result.requests.find(r => r.method === 'placeOrder');
        expect(entry.args.slice(1, 3)).toEqual(['buy_limit', 10]);
    });

    test('a live engine refuses sizingMode legacy on the same connector', () => {
        const {store, replayFrom} = scenarioStore();
        expect(() => new TradingLogic(connectorFor(store, replayFrom), false, {params: {sizingMode: 'legacy'}}))
            .toThrow(/backtest comparison only/);
    });

    test('the connector gives the engine its instrument spec and its currency totals', () => {
        const {store, replayFrom} = scenarioStore();
        const c = connectorFor(store, replayFrom);
        expect(c.getInstrumentSpec(INSTRUMENT)).toMatchObject({
            inverse: true, tickSize: 0.5, contractSize: 10, settlementCurrency: 'BTC', takerFee: 0.00035,
            slippageTicks: 2
        });
        expect(c.getAccountTotal('BTC')).toBe(c.getAccountTotalBTC());
    });

    test('no bar or price from after the simulated time ever reaches the engine', async () => {
        const {store, replayFrom} = scenarioStore();
        const {c} = await runScenario(store, replayFrom);
        const bars = c.trace.filter(e => e.type === 'bar');
        expect(bars.length).toBeGreaterThan(0);
        for (const e of bars) {
            const tf = HistoricalDataConnector.timeframeMinutes(e.timeframe);
            expect(e.bar.time + tf * MINUTE).toBeLessThanOrEqual(e.now);
        }
        for (const e of c.trace.filter(x => x.type === 'price')) {
            const i = Array.prototype.indexOf.call(store.time, e.now - MINUTE);
            expect(e.price).toBe(store.close[i]);
        }
    });

    // The future trades only under exitRules 'legacy': the sell bracket that follows the exit is queued while price
    // sits in the supply zone, which the legacy rule turns into a stop-market entry and the spec rule (#179) treats
    // as a missed limit entry. Both are checked: the prefix property is about the runner, not the rules.
    test.each([['spec', false], ['legacy', true]])(
        'appending future bars changes nothing up to the end of the shorter data (exitRules %s)',
        async (exitRules, trades) => {
            const s = scenarioStore();
            const extra = {params: Object.assign({contextRules: 'legacy', exitRules}, ZONE_LINE_EXITS)};
            const short = await runScenario(s.store, s.replayFrom, extra);
            // Wild future: a crash through the stop, then a spike, after the shorter data ends
            const p = new PathBuilder(s.end, 108);
            p.ramp(60, 5).ramp(200, 5).ramp(100, 30);
            const longBars = [warmupSentinel(s.replayFrom)].concat(s.bars, p.bars);
            const long = await runScenario(toStore(longBars), s.replayFrom, extra);
            expect(long.result.barsReplayed).toBe(short.result.barsReplayed + p.bars.length);
            // Everything the shorter run produced is a prefix of the longer run, item for item
            const prefix = (a, b) => expect(b.slice(0, a.length)).toEqual(a);
            prefix(short.result.ledger, long.result.ledger);
            prefix(short.result.requests, long.result.requests);
            prefix(short.c.trace, long.c.trace);
            expect(long.c.trace.length).toBeGreaterThan(short.c.trace.length);
            expect(long.result.ledger.length > short.result.ledger.length).toBe(trades);
        });

    test('two runs on the same data give the same ledger hash', async () => {
        const s = scenarioStore();
        const a = await runScenario(s.store, s.replayFrom);
        const b = await runScenario(scenarioStore().store, s.replayFrom);
        expect(a.result.ledgerHash).toMatch(/^[0-9a-f]{64}$/);
        expect(b.result.ledgerHash).toBe(a.result.ledgerHash);
        expect(b.result.requests).toEqual(a.result.requests);
    });
});
