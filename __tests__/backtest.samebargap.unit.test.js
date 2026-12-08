/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Issue #197: a protective stop placed for an entry that filled on the current bar, when the stop is already at or
// through the price the entry filled at, must never book the gap as profit. It triggers at once and fills at the worse
// of the stop and the entry's market price (plus slippage), on the simulated BTC broker and on the CME futures broker.
// Synthetic bars only.

jest.mock('deribit-v2-ws-gitchrisqueen');
const SimBroker = require('../src/backtest/simbroker');
const {FuturesBroker, runSpec} = require('../src/backtest/futuresrun');

const T0 = 1700000000000;
const MIN = 60000;

function bar(i, open, high, low, close) {
    return {time: T0 + i * MIN, open, high, low, close};
}

const BTC = {name: 'BTC-PERPETUAL', tick: 0.5, amount: 30};
const ES_SPEC = runSpec('ES');
const ES = {name: ES_SPEC.name, tick: 0.25, amount: 2 * ES_SPEC.contractSize};

function btcBroker(options = {}) {
    return new SimBroker(Object.assign({depositBTC: 1}, options));
}

function esBroker(options = {}) {
    return new FuturesBroker(Object.assign({instruments: [ES_SPEC], deposits: {USD: 1e7}, feePerSideUsd: 0,
        root: 'ES'}, options));
}

/**
 * One entry and its protective stop, placed like the engine does: the stop goes out when the entry's fill update
 * arrives. `long`: the stop sits `risk` below `planned` (above for a short). Bar 0 closes at `lastClose`; the entry is
 * placed after it; bar 1 is the entry bar. Returns the fills of bar 1 (the entry, then any same-bar stop).
 */
async function entryAndStop({make, inst, options, long, entryType, planned, risk, lastClose, bar1}) {
    const b = make(options);
    const stop = long ? planned - risk : planned + risk;
    await b.subscribeOrderUpdates(inst.name, async (orders) => {
        for (const o of orders) {
            if (o.label === 'u|entry' && o.order_state === 'filled') {
                await b.placeOrder(inst.name, long ? 'sell_stop_market' : 'buy_stop_market', o.filled_amount, stop,
                    'u|stop', true);
            }
        }
    });
    b.process(bar(0, lastClose, lastClose, lastClose, lastClose));
    const type = `${long ? 'buy' : 'sell'}_${entryType}`;
    await b.placeOrder(inst.name, type, inst.amount, entryType === 'market' ? 0 : planned, 'u|entry');
    const fills = b.process(bar1);
    fills.push(...await b.flushUpdates());
    return {b, fills, stop};
}

// The rule lives in SimBroker._evaluate, which FuturesBroker inherits (through DatedBroker) and does not override.
// Each instrument runs through both brokers, so neither a BTC-only nor a futures-only fix passes
function btcOnFuturesBroker(options = {}) {
    return new FuturesBroker(Object.assign({depositBTC: 1, feePerSideUsd: 0, root: 'ES'}, options));
}

function esOnSimBroker(options = {}) {
    return new SimBroker(Object.assign({instruments: [ES_SPEC], deposits: {USD: 1e7}}, options));
}

const brokers = [
    ['BTC-PERPETUAL (SimBroker)', btcBroker, BTC, 10000, 100],
    ['BTC-PERPETUAL (FuturesBroker)', btcOnFuturesBroker, BTC, 10000, 100],
    ['ES (FuturesBroker)', esBroker, ES, 5000, 5],
    ['ES (SimBroker)', esOnSimBroker, ES, 5000, 5],
];

describe.each(brokers)('%s: a stop through the market on its entry bar (issue #197)', (label, make, inst, P, R) => {
    const slip = 2 * inst.tick;
    const gap = 3 * R;

    for (const mode of ['pessimistic', 'ohlc_path']) {
        test(`${mode}: long market entry after a gap down through the stop fills the stop at the open, not the stop`,
            async () => {
                const open = P - gap;
                const {b, fills} = await entryAndStop({make, inst, options: {sameBarMode: mode}, long: true,
                    entryType: 'market', planned: P, risk: R, lastClose: P,
                    bar1: bar(1, open, open + 0.5 * R, open - 0.5 * R, open)});
                expect(fills.map((f) => [f.label, f.price])).toEqual([['u|entry', open + slip],
                    ['u|stop', open - slip]]);
                expect(fills[1].realized_pnl).toBeLessThan(0);
                expect(b.getPosition(inst.name).size).toBe(0);
            });

        test(`${mode}: short market entry after a gap up through the stop fills the stop at the open`, async () => {
            const open = P + gap;
            const {fills} = await entryAndStop({make, inst, options: {sameBarMode: mode}, long: false,
                entryType: 'market', planned: P, risk: R, lastClose: P,
                bar1: bar(1, open, open + 0.5 * R, open - 0.5 * R, open)});
            expect(fills.map((f) => [f.label, f.price])).toEqual([['u|entry', open - slip],
                ['u|stop', open + slip]]);
            expect(fills[1].realized_pnl).toBeLessThan(0);
        });

        test(`${mode}: a marketable long limit filled far below plan books no gap profit`, async () => {
            // The last close is already through the limit, so it takes liquidity at the open (the T16 pattern)
            const open = P - gap;
            const {fills} = await entryAndStop({make, inst, options: {sameBarMode: mode}, long: true,
                entryType: 'limit', planned: P, risk: R, lastClose: P - gap,
                bar1: bar(1, open, open + 0.5 * R, open - 0.5 * R, open)});
            expect(fills.map((f) => [f.label, f.price])).toEqual([['u|entry', open + slip],
                ['u|stop', open - slip]]);
            expect(fills[1].realized_pnl).toBeLessThan(0);
        });

        test(`${mode}: restingGapFill 'open': a resting short limit gapped through books no gap profit`, async () => {
            const open = P + gap;
            const {fills} = await entryAndStop({make, inst, options: {sameBarMode: mode, restingGapFill: 'open'},
                long: false, entryType: 'limit', planned: P, risk: R, lastClose: P - R,
                bar1: bar(1, open, open + 0.5 * R, open - 0.5 * R, open)});
            expect(fills.map((f) => [f.label, f.price])).toEqual([['u|entry', open], ['u|stop', open + slip]]);
            expect(fills[1].realized_pnl).toBeLessThan(0);
        });
    }

    test("restingGapFill 'limit' (the fsd- setting): the entry books at its limit and the stop at its stop price",
        async () => {
            // Unchanged by #197: the entry is booked at the limit, so the stop is not through it; a loss of 1 R + slip
            const open = P - gap;
            const {fills, stop} = await entryAndStop({make, inst, options: {}, long: true, entryType: 'limit',
                planned: P, risk: R, lastClose: P + R, bar1: bar(1, open, open + 0.5 * R, open - 0.5 * R, open)});
            expect(fills.map((f) => [f.label, f.price])).toEqual([['u|entry', P], ['u|stop', stop - slip]]);
        });

    test('a stop not through the market at the entry fill keeps the stop price (control)', async () => {
        // Market entry at the open, above the stop; the bar then trades down through the stop
        const {fills, stop} = await entryAndStop({make, inst, options: {}, long: true, entryType: 'market',
            planned: P, risk: R, lastClose: P, bar1: bar(1, P, P + 0.5 * R, P - 2 * R, P - R)});
        expect(fills.map((f) => [f.label, f.price])).toEqual([['u|entry', P + slip], ['u|stop', stop - slip]]);
    });
});
