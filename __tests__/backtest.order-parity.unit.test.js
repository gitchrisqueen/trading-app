/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Live-versus-backtest order parity (issue #90, task E06d).
 *
 * A backtest result is evidence only if the engine sends the simulated broker the orders it would send the live
 * exchange. Each scenario here runs ONE seeded bar stream through the real TradingLogic twice:
 *
 *   simulated  engine -> HistoricalDataConnector -> SimBroker          (what `npm run backtest` does)
 *   live       engine -> Deribit adapter (src/deribit.js) -> Connection (deribit-v2-ws-gitchrisqueen) ->
 *              a fake `sendMessage`, the network boundary, backed by a second SimBroker
 *
 * and compares the order actions of the two runs with each other (place, edit, cancel, close: instrument, order type,
 * side, size, price, stop price, label, reduce-only, and the simulated time). The scenarios are not pinned to a hash,
 * so a change to the trading rules (odds enhancers, risk limits) moves both runs together and leaves this suite
 * passing. It fails when the adapter, the broker or the engine's calls to them make the two paths differ.
 *
 * The normal form and every difference found are in docs/testing.md, "Order parity". Not covered: exchange-side
 * behaviour, the market-data, account and price feeds, and the start-up handshake.
 */

const SimBroker = require('../src/backtest/simbroker');
const Deribit = require('../src/deribit');
const {runSimulated, runLive, fakeExchange, syntheticReplay, normalizeSim, normalizeWire, firstDifference,
    summarizeActions} = require('./fixtures/order-parity');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');

// Each scenario: engine parameters and, for the last one, an existing position seeded into both exchanges
const SCENARIOS = Object.freeze([
    {name: 'spec rules, limit entries', replay: {}, params: {}},
    // Since #193 the default seed's only plan 2 trade is dropped before it is placed: its zone was visited while it
    // waited in the queue, and its score with the lower freshness is under the minimum. The first candidate seed
    // whose run places a protective stop (so an entry filled) is used.
    {name: 'plan 2 exits with the technical trail', replay: {}, params: {exitPlan: 'plan2', trailMode: 'technical'},
        seeds: [4, ...Array.from({length: 40}, (_, i) => i + 1)],
        wants: (actions) => actions.some((a) => a.action === 'place' && a.type === 'stop_market')},
    {name: 'zone-target exit plan with the technical trail', replay: {},
        params: {exitPlan: 'zone_target', trailMode: 'technical'}},
    // The base of the mutants below, so it must reach a stop edit and an entry cancel. Since #197 (a stop through the
    // market on its entry bar fills at the market, not at the stop) the default seed 4 reaches no stop edit: its long
    // limit entry that filled at 1150.5, below its 1156.5 stop, now stops out at 1148.5 instead of a 1155.5 profit,
    // and later trades differ. Seed 1 was the first candidate to reach both with that change.
    {name: 'legacy exit rules (backtest-only rule set)', replay: {},
        params: {exitRules: 'legacy', freshnessRules: 'legacy'},
        seeds: [1, ...Array.from({length: 40}, (_, i) => i + 1)],
        wants: (actions) => actions.some((a) => a.action === 'edit') &&
            actions.some((a) => a.action === 'cancel' && a.label.endsWith('|entry'))},
    // Market entries are rare on the synthetic bars, and a rule change moves which seed trades. `seeds` lists
    // candidates, the first that makes `wants` true is used, so a rule change does not need an edit here while
    // some candidate still trades. Seed 15 was the first to place a market order on master f4dbc78.
    {name: 'confirmation entries (market orders)', replay: {},
        seeds: [15, 3, ...Array.from({length: 40}, (_, i) => i + 1)],
        wants: (actions) => actions.some((a) => a.action === 'place' && a.type === 'market'),
        params: {entryMode: 'confirmation', trailMode: 'technical'}},
    {name: 'a position the engine did not open (market close)', replay: {}, params: {},
        // A market buy placed before the first bar fills at its open: a position with no bracket behind it
        prepare: async (replay) => {
            await replay.broker.placeOrder(replay.instrument, 'buy_market', 100, 0, 'preexisting|entry', false);
        }},
]);

const cache = new Map();

/** Run a scenario on both paths once per test file. Keeps only what the tests read, not the engines. */
function runBoth(scenario) {
    if (!cache.has(scenario.name)) {
        cache.set(scenario.name, (async () => {
            const keep = (r) => ({actions: r.actions, ledger: r.result.ledger, ledgerHash: r.result.ledgerHash,
                barsReplayed: r.result.barsReplayed});
            const specFor = (replay) => ({replay: syntheticReplay(replay), params: scenario.params,
                prepare: scenario.prepare});
            let spec = specFor(scenario.replay);
            let simulatedRun = null;
            for (const seed of scenario.seeds || []) {
                spec = specFor(Object.assign({}, scenario.replay, {seed: seed}));
                simulatedRun = await runSimulated(spec);
                if (scenario.wants(simulatedRun.actions)) {
                    break;
                }
            }
            const simulated = keep(simulatedRun || await runSimulated(spec));
            const liveRun = await runLive(spec);
            return {simulated, live: Object.assign(keep(liveRun), {wire: liveRun.wire}), spec};
        })());
    }
    return cache.get(scenario.name);
}

const fills = (run) => run.ledger.filter((e) => e.type === 'fill');
const count = (actions, key) => actions.reduce((o, a) => Object.assign(o, {[key(a)]: (o[key(a)] || 0) + 1}), {});

describe.each(SCENARIOS)('order parity, $name', (scenario) => {
    let run;

    beforeAll(async () => {
        run = await runBoth(scenario);
    }, 240000);

    test('the run places orders and reaches fills (a parity test over no orders proves nothing)', () => {
        if (process.env.PARITY_DEBUG) {
            // Counts per scenario, printed before the checks so a scenario that trades nothing still shows them
            // (docs/testing.md, "Adding a scenario")
            process.stdout.write(`[parity] ${scenario.name}: ${summarizeActions(run.simulated.actions)}; ` +
                `fills ${fills(run.simulated).length}\n`);
        }
        expect(run.simulated.barsReplayed).toBe(run.live.barsReplayed);
        expect(run.simulated.barsReplayed).toBeGreaterThan(0);
        expect(count(run.simulated.actions, (a) => a.action).place).toBeGreaterThan(0);
        expect(fills(run.simulated).length).toBeGreaterThan(0);
    });

    test('the live path sends the same order actions as the simulated path', () => {
        // The first difference by index, not a diff of the whole list: see docs/testing.md, "When a parity test fails"
        expect(firstDifference(run.simulated.actions, run.live.actions)).toBeNull();
        expect(run.live.actions).toEqual(run.simulated.actions);
    });

    test('the same orders fill the same way (ledger hash)', () => {
        // A consequence of equal actions on equal bars, not an extra rule: it catches an action the normal form
        // does not carry (an argument the comparison does not read)
        expect(run.live.ledgerHash).toBe(run.simulated.ledgerHash);
    });

    test('every request has the wire shape Deribit expects', () => {
        const SHAPE = {
            limit: ['amount', 'instrument_name', 'label', 'price', 'type'],
            stop_market: ['amount', 'instrument_name', 'label', 'stop_price', 'trigger', 'type'],
            market: ['amount', 'instrument_name', 'label', 'type'],
        };
        let checked = 0;
        for (const w of run.live.wire) {
            const p = w.params;
            if (w.method === 'private/buy' || w.method === 'private/sell') {
                // reduce_only is sent only when true
                expect(Object.keys(p).filter((k) => k !== 'reduce_only').sort()).toEqual(SHAPE[p.type]);
                expect(p.reduce_only === undefined || p.reduce_only === true).toBe(true);
                if (p.type === 'stop_market') {
                    expect(p.trigger).toBe('mark_price');
                }
                // The engine caps a label at its uidMaxLength; Deribit refuses a longer one
                expect(p.label.length).toBeLessThanOrEqual(64);
                checked++;
            } else if (w.method === 'private/edit') {
                expect(Object.keys(p).sort()).toEqual(['amount', 'order_id', 'stop_price']);
                checked++;
            } else if (w.method === 'private/cancel_by_label') {
                expect(Object.keys(p)).toEqual(['label']);
                checked++;
            } else if (w.method === 'private/close_position') {
                expect(p).toEqual({instrument_name: 'BTC-PERPETUAL', type: 'market'});
                checked++;
            }
        }
        expect(checked).toBe(run.live.actions.length);
    });
});

describe('order parity, what the scenarios as a set reach', () => {
    let runs;

    beforeAll(async () => {
        runs = await Promise.all(SCENARIOS.map((s) => runBoth(s)));
    }, 240000);

    const entryUid = (label) => label.split('|').slice(0, -1).join('|');

    test('an entry fills and its stop and target legs are placed reduce-only', () => {
        const found = runs.some((run) => {
            const filled = new Set(fills(run.simulated).filter((e) => e.label.endsWith('|entry'))
                .map((e) => entryUid(e.label)));
            const legs = (role) => new Set(run.simulated.actions.filter((a) => a.action === 'place' &&
                a.reduceOnly && a.label.endsWith(`|${role}`)).map((a) => entryUid(a.label)));
            const stops = legs('stop');
            const targets = legs('target');
            return [...filled].some((uid) => stops.has(uid) && targets.has(uid));
        });
        expect(found).toBe(true);
    });

    test('a stop is edited', () => {
        expect(runs.some((run) => run.simulated.actions.some((a) => a.action === 'edit'))).toBe(true);
    });

    test('an unfilled entry is cancelled', () => {
        const found = runs.some((run) => {
            const filled = new Set(fills(run.simulated).map((e) => e.label));
            return run.simulated.actions.some((a) => a.action === 'cancel' && a.label.endsWith('|entry') &&
                !filled.has(a.label));
        });
        expect(found).toBe(true);
    });

    test('the position is closed at market', () => {
        expect(runs.some((run) => run.simulated.actions.some((a) => a.action === 'close'))).toBe(true);
    });

    test('a market order is placed', () => {
        expect(runs.some((run) => run.simulated.actions.some((a) => a.action === 'place' && a.type === 'market')))
            .toBe(true);
    });
});

describe('order parity, the comparison catches a difference', () => {
    // Each mutant changes the live adapter the way a real regression would, then the live actions must differ from
    // the simulated ones. Without these, a harness that compared a list with itself would pass every test above.
    let base;

    // The base must reach a stop edit and an entry cancel. Since #179 (no stop-market entry from inside the zone) the
    // spec-rule scenarios on this seed reach no stop edit, so the base is the legacy exit rules scenario, whose seed
    // list picks a seed that does (its `wants`). The mutants change the adapter, not the rules, so the rule set of
    // the base does not matter.
    beforeAll(async () => {
        base = await runBoth(SCENARIOS[3]);
    }, 240000);

    const MUTANTS = Object.freeze({
        'a stop edit is dropped': (adapter) => {
            adapter.editStopOrder = async () => {};
        },
        'a limit price moves one tick': (adapter) => {
            const place = adapter.placeOrder.bind(adapter);
            adapter.placeOrder = (instrument, type, size, price, ...rest) =>
                place(instrument, type, size, type.endsWith('_limit') ? parseFloat(price) + 0.5 : price, ...rest);
        },
        'a cancel is dropped': (adapter) => {
            adapter.cancelByLabel = async () => true;
        },
        'the order size is cut by one contract': (adapter) => {
            const place = adapter.placeOrder.bind(adapter);
            adapter.placeOrder = (instrument, type, size, ...rest) => place(instrument, type, size - 10, ...rest);
        },
    });

    test.each(Object.keys(MUTANTS))('%s', async (name) => {
        const mutant = await runLive(Object.assign({}, base.spec, {mutateAdapter: MUTANTS[name]}));
        expect(mutant.actions).not.toEqual(base.simulated.actions);
    }, 240000);

    test('the normal form drops a reduce-only flag only through the label rule', () => {
        const sim = normalizeSim([{time: 1, method: 'placeOrder',
            args: ['BTC-PERPETUAL', 'sell_stop_market', 100, 99, 'u|entry', false]}]);
        const noFlag = normalizeWire([{time: 1, method: 'private/sell', params: {instrument_name: 'BTC-PERPETUAL',
            amount: 100, type: 'stop_market', label: 'u|stop', stop_price: 99, trigger: 'mark_price'}}]);
        const flagged = normalizeWire([{time: 1, method: 'private/sell', params: {instrument_name: 'BTC-PERPETUAL',
            amount: 100, type: 'stop_market', label: 'u|entry', stop_price: 99, trigger: 'mark_price',
            reduce_only: true}}]);
        expect(sim[0].reduceOnly).toBe(false);
        expect(noFlag[0].reduceOnly).toBe(false);
        expect(flagged[0].reduceOnly).toBe(true);
    });
});

describe('order parity, the two brokers directly (what the engine runs do not reach)', () => {
    function adapterOnFakeExchange() {
        const replay = new HistoricalDataConnector({instrument: 'BTC-PERPETUAL', timeframes: [60], replayFrom: 0,
            store: {length: 1, time: Float64Array.of(-60000), open: Float64Array.of(100), high: Float64Array.of(101),
                low: Float64Array.of(99), close: Float64Array.of(100), volume: Float64Array.of(1),
                meta: {files: [], manifestGaps: 0}}});
        const exchange = fakeExchange(replay);
        return {adapter: new Deribit(exchange.connection, false), exchange, replay};
    }

    test('the order-type strings are the same', () => {
        const {adapter} = adapterOnFakeExchange();
        expect(adapter.getOrderTypes()).toEqual(SimBroker.ORDER_TYPES);
    });

    test('SimBroker sends a stop or target label reduce-only, as the Deribit adapter does', async () => {
        // The normal form of the simulated side relies on this rule
        const {adapter, exchange, replay} = adapterOnFakeExchange();
        await replay.broker.placeOrder('BTC-PERPETUAL', 'sell_stop_market', 100, 99, 'u|stop', false);
        await replay.broker.placeOrder('BTC-PERPETUAL', 'sell_stop_market', 100, 98, 'v|entry', false);
        const open = (await replay.broker.getOpenOrders('BTC-PERPETUAL')).result;
        expect(open.find((o) => o.label === 'u|stop').reduce_only).toBe(true);
        expect(open.find((o) => o.label === 'v|entry').reduce_only).toBe(false);
        await adapter.placeOrder('BTC-PERPETUAL', 'sell_stop_market', 100, 97, 'w|stop', false);
        expect(exchange.wire.pop().params.reduce_only).toBe(true);
    });

    test('a rejected edit and a cancel with no match: neither path throws, both report the same result', async () => {
        const {adapter, replay} = adapterOnFakeExchange();
        // Both resolve false for a refused edit and never throw (issue #151); TradeManager.moveStop alerts on false.
        await expect(adapter.editStopOrder('no-such-order', 10, 100)).resolves.toBe(false);
        await expect(replay.broker.editStopOrder('no-such-order', 10, 100)).resolves.toBe(false);
        await expect(adapter.cancelByLabel('no-such-label')).resolves.toBe(true);
        await expect(replay.broker.cancelByLabel('no-such-label')).resolves.toBe(true);
    });

    test('an order of an unknown type is rejected by both brokers, naming the type (issue #156)', async () => {
        // Formerly KNOWN DEFECT (E06d): `Deribit.placeOrder` had no default branch in its switch, so an unknown order
        // type resolved with nothing sent and the engine recorded the order as placed. Both brokers now reject it.
        const {adapter, exchange, replay} = adapterOnFakeExchange();
        await expect(adapter.placeOrder('BTC-PERPETUAL', 'buy_stop_limit', 100, 99, 'x|entry', false))
            .rejects.toThrow('unsupported order type buy_stop_limit');
        expect(exchange.wire.filter((w) => w.method === 'private/buy')).toEqual([]);
        await expect(replay.broker.placeOrder('BTC-PERPETUAL', 'buy_stop_limit', 100, 99, 'x|entry', false))
            .rejects.toThrow('unsupported order type buy_stop_limit');
    });

    describe('malformed arguments are rejected the same way by both brokers (issue #258)', () => {
        const CASES = [
            // An omitted label (undefined) takes the interface default 'tradingapp' on both brokers, so it is not here
            ['a null label', 'buy_limit', 100, 99, null, 'missing order label'],
            ['an empty label', 'buy_limit', 100, 99, '', 'missing order label'],
            ['a blank label', 'buy_limit', 100, 99, '  ', 'missing order label'],
            ['a NaN size', 'buy_limit', NaN, 99, 'x|entry', 'invalid order size NaN'],
            ['an undefined size', 'buy_market', undefined, 0, 'x|entry', 'invalid order size undefined'],
            ['a zero size', 'sell_limit', 0, 99, 'x|entry', 'invalid order size 0'],
            ['a negative size', 'sell_market', -10, 0, 'x|entry', 'invalid order size -10'],
            ['an infinite size', 'buy_limit', Infinity, 99, 'x|entry', 'invalid order size Infinity'],
            ['a NaN limit price', 'buy_limit', 100, NaN, 'x|entry', 'invalid order price NaN for buy_limit'],
            ['a zero stop price', 'sell_stop_market', 100, 0, 'x|stop', 'invalid order price 0 for sell_stop_market'],
            ['a negative limit price', 'sell_limit', 100, -5, 'x|target', 'invalid order price -5 for sell_limit'],
            ['a missing stop price', 'buy_stop_market', 100, undefined, 'x|stop',
                'invalid order price undefined for buy_stop_market'],
        ];

        test.each(CASES)('%s', async (name, type, size, price, label, message) => {
            const tail = message.startsWith('missing') ? '' : ': must be a finite number above 0';
            const {adapter, exchange, replay} = adapterOnFakeExchange();
            const call = (broker) => broker.placeOrder('BTC-PERPETUAL', type, size, price, label, false);
            const live = await call(adapter).then(() => null, (e) => e.message);
            const sim = await call(replay.broker).then(() => null, (e) => e.message);
            expect(live).toBe(`Deribit: ${message}${tail}`);
            expect(sim).toBe(`SimBroker: ${message}${tail}`);
            expect(exchange.wire.filter((w) => /^private\/(buy|sell)$/.test(w.method))).toEqual([]);
            expect((await replay.broker.getOpenOrders('BTC-PERPETUAL')).result).toEqual([]);
        });

        test('a market order carries no price, so a missing price is accepted by both', async () => {
            const {adapter, exchange, replay} = adapterOnFakeExchange();
            await adapter.loadChalk();
            await expect(adapter.placeOrder('BTC-PERPETUAL', 'buy_market', 100, undefined, 'x|entry', false))
                .resolves.toBeUndefined();
            await expect(replay.broker.placeOrder('BTC-PERPETUAL', 'buy_market', 100, undefined, 'x|entry', false))
                .resolves.toBeUndefined();
            expect(exchange.wire.filter((w) => w.method === 'private/buy')).toHaveLength(1);
        });

        test('numeric strings are read as numbers by both', async () => {
            const {adapter, replay} = adapterOnFakeExchange();
            await adapter.loadChalk();
            await expect(adapter.placeOrder('BTC-PERPETUAL', 'buy_limit', '100', '99', 'x|entry', false))
                .resolves.toBeUndefined();
            await expect(replay.broker.placeOrder('BTC-PERPETUAL', 'buy_limit', '100', '99', 'x|entry', false))
                .resolves.toBeUndefined();
        });
    });
});
