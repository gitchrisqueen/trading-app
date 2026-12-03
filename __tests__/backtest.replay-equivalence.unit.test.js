/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Replay equivalence (issue #123). A seeded synthetic replay of two days of 1-minute bars (after one day of
 * warm-up) runs through the real TradingLogic and the simulated broker, on the "hourly" preset (HTF 60, ITF 15,
 * LTF 5). The ledger hash and the sequence of order calls are pinned. The expected values are computed on
 * unmodified master, with no engine performance work, so a change that is meant to keep every result (bar
 * storage, range reads, freshness counting) must leave them exactly as they are. First pinned on 97308fb;
 * regenerated on 0eeb248, whose fix for #121 (#128) stops a finished bracket from being placed again, and on
 * 619677e, after the curve and trend rules of T22 (#132), and on 20c165d, after the sizing rules of T18 (#131).
 *
 * If a later task changes a trading rule on purpose, these values move. Regenerate them on the new master with
 * the rule change and no other change, and say so in that PR.
 */

const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest, hashJson} = require('../src/backtest/runner');
const {syntheticReplay} = require('./fixtures/replay-synthetic');

// Computed on unmodified master 20c165d (2026-12-03)
const EXPECTED = Object.freeze({
    barsReplayed: 2880,
    ledgerEntries: 33,
    ledgerHash: 'e26dcd8f70f54947f1ab6d859221adbd9c5e7f14c703f7b6004c86ba64341e19',
    requests: 62,
    requestsHash: '2971bb1806142eab1d01deee37b2c4b9bb8f6c064e84ce6dbe8c4c494772bee0',
    methods: {placeOrder: 29, cancelByLabel: 29, editStopOrder: 4},
    fills: {entry: 8, stop: 8},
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
