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
 * see DEFAULTS in fixtures/replay-synthetic.js), because the first seed placed no orders under T19. Regenerated
 * again with the entry and exit rules of T23 (#68) on master ef29dad plus that change only; `exitRules: 'legacy'`
 * still reproduces the 5bfeecc ledger exactly (the last test).
 *
 * If a later task changes a trading rule on purpose, these values move. Regenerate them on the new master with
 * the rule change and no other change, and say so in that PR.
 */

const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest, hashJson} = require('../src/backtest/runner');
const {syntheticReplay} = require('./fixtures/replay-synthetic');

// Computed on master ef29dad with the T23 change (2026-12-03)
const EXPECTED = Object.freeze({
    barsReplayed: 5760,
    ledgerEntries: 43,
    ledgerHash: '922648c1456718817c6e9d0f88d482bdf2b9da0ffd7c8d7aa0d1e7a0b720eced',
    requests: 64,
    requestsHash: '3dce7212f1ab8254637a2836df7f4542087893724ed49b3da16d72aaf3e3abf6',
    methods: {placeOrder: 33, cancelByLabel: 30, editStopOrder: 1},
    fills: {entry: 11, target: 2, stop: 8},
});
// Before T23, computed on unmodified master 5bfeecc: what `exitRules: 'legacy'` must still give
const PRE_T23 = Object.freeze({
    ledgerEntries: 27,
    ledgerHash: 'f688c6ee257b745663c26126f373eff07b38e24a42e683a6cbef9dd54aa98c0f',
    requestsHash: '0080ebc78461b40bb25c9e1e70effeea33b71139736374a2f9d80c88a86585fd',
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

    test('exitRules legacy (T23) reproduces the pre-T23 ledger and order calls exactly', async () => {
        const s = syntheticReplay();
        const connector = new HistoricalDataConnector({instrument: s.instrument,
            timeframes: [s.timeframes.HTF, s.timeframes.ITF, s.timeframes.LTF], replayFrom: s.replayFrom,
            store: s.store});
        const spies = ['log', 'error', 'warn'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
        let legacy;
        try {
            legacy = await runBacktest({connector: connector, timeframes: s.timeframes,
                params: {exitRules: 'legacy'}});
        } finally {
            spies.forEach((spy) => spy.mockRestore());
        }
        expect(legacy.ledger).toHaveLength(PRE_T23.ledgerEntries);
        expect(legacy.ledgerHash).toBe(PRE_T23.ledgerHash);
        expect(hashJson(legacy.requests.map((r) => [r.time, r.method, r.args]))).toBe(PRE_T23.requestsHash);
    }, 120000);
});
