/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Replay equivalence (issue #123). A seeded synthetic replay of four days of 1-minute bars (after one day of
 * warm-up) runs through the real TradingLogic and the simulated broker, on the "hourly" preset (HTF 60, ITF 15,
 * LTF 5). The ledger hash and the sequence of order calls are pinned. The expected values are computed on
 * unmodified master, with no engine performance work, so a change that is meant to keep every result (bar
 * storage, range reads, freshness counting) must leave them exactly as they are. First pinned on 97308fb;
 * regenerated on 0eeb248, whose fix for #121 (#128) stops a finished bracket from being placed again, and on
 * 619677e, after the curve and trend rules of T22 (#132), on 20c165d, after the sizing rules of T18 (#131), and on
 * 5bfeecc, after the zone detection of T19 (#135). The default seed and length changed then (seed 4, four days;
 * see DEFAULTS in fixtures/replay-synthetic.js), because the first seed placed no orders under T19.
 *
 * If a later task changes a trading rule on purpose, these values move. Regenerate them on the new master with
 * the rule change and no other change, and say so in that PR.
 */

const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest, hashJson} = require('../src/backtest/runner');
const {syntheticReplay} = require('./fixtures/replay-synthetic');

// Computed on unmodified master 5bfeecc (2026-12-03)
const EXPECTED = Object.freeze({
    barsReplayed: 5760,
    ledgerEntries: 27,
    ledgerHash: 'f688c6ee257b745663c26126f373eff07b38e24a42e683a6cbef9dd54aa98c0f',
    requests: 47,
    requestsHash: '0080ebc78461b40bb25c9e1e70effeea33b71139736374a2f9d80c88a86585fd',
    methods: {placeOrder: 25, cancelByLabel: 22},
    fills: {entry: 7, stop: 6},
});

function count(items, key) {
    const out = {};
    for (const item of items) {
        out[key(item)] = (out[key(item)] || 0) + 1;
    }
    return out;
}

describe('replay equivalence', () => {
    let result;

    beforeAll(async () => {
        const s = syntheticReplay();
        const connector = new HistoricalDataConnector({instrument: s.instrument,
            timeframes: [s.timeframes.HTF, s.timeframes.ITF, s.timeframes.LTF], replayFrom: s.replayFrom,
            store: s.store});
        // The engine reports unprotected positions and failed events on the console; keep the test output quiet
        const spies = ['log', 'error', 'warn'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
        try {
            result = await runBacktest({connector: connector, timeframes: s.timeframes});
        } finally {
            spies.forEach((spy) => spy.mockRestore());
        }
        expect(connector.fatalError).toBeNull();
    }, 120000);

    test('the replay is long enough to trade: entries fill and positions exit', () => {
        expect(result.barsReplayed).toBe(EXPECTED.barsReplayed);
        const fills = count(result.ledger.filter((e) => e.type === 'fill'), (e) => e.label.split('|').pop());
        expect(fills).toEqual(EXPECTED.fills);
        expect(fills.entry).toBeGreaterThan(1);
    });

    test('the ledger hash is unchanged', () => {
        expect(result.ledger).toHaveLength(EXPECTED.ledgerEntries);
        expect(result.ledgerHash).toBe(EXPECTED.ledgerHash);
    });

    test('the sequence of order calls is unchanged', () => {
        expect(result.requests).toHaveLength(EXPECTED.requests);
        expect(count(result.requests, (r) => r.method)).toEqual(EXPECTED.methods);
        expect(hashJson(result.requests.map((r) => [r.time, r.method, r.args]))).toBe(EXPECTED.requestsHash);
    });
});
