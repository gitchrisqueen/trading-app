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
 * T20 (freshness as visits, #65) changed the default. The values above stay pinned under
 * `freshnessRules: 'legacy'` (they are exactly the values of 5bfeecc, so the legacy count is unchanged); the values
 * under the new default, `spec`, were computed on the T20 branch and are pinned beside them.
 *
 * T21 (odds enhancers, #66) changed the default again. Both sets above stay pinned, now under
 * `scoringRules: 'legacy'` (the scoring and the minimum score before T21): that they still match is the proof
 * that the legacy scoring is exactly the old one. The values under the new default, `scoringRules: 'spec'` with
 * `freshnessRules: 'spec'`, were computed on the T21 branch and are pinned third.
 *
 * If a later task changes a trading rule on purpose, these values move. Regenerate them on the new master with
 * the rule change and no other change, and say so in that PR.
 */

const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest, hashJson} = require('../src/backtest/runner');
const {syntheticReplay} = require('./fixtures/replay-synthetic');

// Computed on unmodified master 5bfeecc (2026-12-03). Run under freshnessRules 'legacy', scoringRules 'legacy'.
const LEGACY = Object.freeze({
    barsReplayed: 5760,
    ledgerEntries: 27,
    ledgerHash: 'f688c6ee257b745663c26126f373eff07b38e24a42e683a6cbef9dd54aa98c0f',
    requests: 47,
    requestsHash: '0080ebc78461b40bb25c9e1e70effeea33b71139736374a2f9d80c88a86585fd',
    methods: {placeOrder: 25, cancelByLabel: 22},
    fills: {entry: 7, stop: 6},
});

// Computed on the T20 branch (2026-12-03). Run under freshnessRules 'spec', scoringRules 'legacy': fewer brackets,
// because a zone a wick has touched is no longer fresh.
const SPEC = Object.freeze({
    barsReplayed: 5760,
    ledgerEntries: 23,
    ledgerHash: '96894d6176b4ecff687cd39c648d955ea9747254da2d8bc0d6d94d1c56415c45',
    requests: 41,
    requestsHash: '758aceb0296d3bf28e14b50b36d6df248a2fb87d59716dfd2dce9c75a175331b',
    methods: {placeOrder: 22, cancelByLabel: 19},
    fills: {entry: 6, stop: 5},
});

// Computed on the T21 branch (2026-12-03). Run under the defaults, freshnessRules 'spec' and scoringRules 'spec': fewer
// brackets again, because the minimum score is 8 and the entry zone is the one scored.
const SPEC_SCORING = Object.freeze({
    barsReplayed: 5760,
    ledgerEntries: 19,
    ledgerHash: 'dbc40543bd1bd87c45068a83ff8cef4127a625254a9daeba2182cdd58ecebeab',
    requests: 31,
    requestsHash: 'c8947dadfe29566321c38b3bfeccd44fbdf89147347d1620770dde7cb5807424',
    methods: {placeOrder: 17, cancelByLabel: 14},
    fills: {entry: 5, stop: 4},
});

function count(items, key) {
    const out = {};
    for (const item of items) {
        out[key(item)] = (out[key(item)] || 0) + 1;
    }
    return out;
}

describe.each([
    ['freshnessRules legacy, scoringRules legacy', {freshnessRules: 'legacy', scoringRules: 'legacy'}, LEGACY],
    ['freshnessRules spec, scoringRules legacy', {freshnessRules: 'spec', scoringRules: 'legacy'}, SPEC],
    ['freshnessRules spec, scoringRules spec', {freshnessRules: 'spec', scoringRules: 'spec'}, SPEC_SCORING],
])('replay equivalence, %s', (label, rules, EXPECTED) => {
    let result;

    beforeAll(async () => {
        const s = syntheticReplay();
        const connector = new HistoricalDataConnector({instrument: s.instrument,
            timeframes: [s.timeframes.HTF, s.timeframes.ITF, s.timeframes.LTF], replayFrom: s.replayFrom,
            store: s.store});
        // The engine reports unprotected positions and failed events on the console; keep the test output quiet
        const spies = ['log', 'error', 'warn'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
        try {
            result = await runBacktest({connector: connector, timeframes: s.timeframes,
                params: rules});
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
