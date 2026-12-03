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
 * T20 (freshness as visits, #65) changed the default. The 5bfeecc values stayed pinned under
 * `freshnessRules: 'legacy'`; the values under the new default, `spec`, were computed on the T20 branch.
 *
 * T23 (entries and exits, #68) changed the default exit rules. Both sets were regenerated on master 6beeac9 plus the
 * T23 change only. Under `exitRules: 'legacy'` and `freshnessRules: 'legacy'` the replay still gives the 5bfeecc
 * ledger and order calls exactly (PRE_T23, the last test).
 *
 * T21 (odds enhancers, #66) changed the default again. Both sets above stay pinned, now under
 * `scoringRules: 'legacy'` (the scoring and the minimum score before T21): that they still match is the proof
 * that the legacy scoring is exactly the old one. The values under the new default, `scoringRules: 'spec'` with
 * `freshnessRules: 'spec'`, were computed on the T21 branch and are pinned third.
 *
 * T24 (risk limits, #69) added limits that, at their defaults, trip in this replay under the pre-T21 scoring (the
 * daily loss limit on day 4, then the loss-streak pause), which is meant: they stop entries. These pins are about the
 * trading rules, so every run here uses the limits widened to the edge of their allowed ranges (WIDE_LIMITS), where
 * nothing trips, and must still give the values above exactly. `__tests__/engine.risklimits.unit.test.js` proves
 * the limits in replays of their own.
 *
 * Issue #179 changed the default entry rule: under `exitRules: 'spec'` a queued limit entry that finds price at its
 * entry or inside its zone is missed (not sent, dropped from the queue), where it used to go out as a stop-market
 * entry. LEGACY, SPEC and SPEC_SCORING all run under the default `exitRules: 'spec'`, so all three moved; they were
 * regenerated on master 92743a4 plus the #179 change only. On master this replay sent 6, 4 and 4 stop-market entries
 * under the three sets, and 6, 4 and 4 of the entry fills were taker fills; with #179 it sends none and every entry
 * fill is a maker fill. Fewer brackets trade, so the sets no longer reach a target fill or a stop edit (the exit
 * suites cover those). PRE_T23 runs under `exitRules: 'legacy'` and did not move.
 *
 * If a later task changes a trading rule on purpose, these values move. Regenerate them on the new master with
 * the rule change and no other change, and say so in that PR.
 */

const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest, hashJson} = require('../src/backtest/runner');
const {syntheticReplay} = require('./fixtures/replay-synthetic');

// Risk limits (T24) at the widest values they accept, so none trips and the pins below measure the rules alone
const WIDE_LIMITS = Object.freeze({maxDailyLossPct: 0.2, maxDrawdownPct: 0.5, lossStreakLimit: 100});

// Computed on master 92743a4 with the #179 change (2026-12-03). Run under freshnessRules 'legacy' and scoringRules
// 'legacy' (the scoring before T21).
const LEGACY = Object.freeze({
    barsReplayed: 5760,
    ledgerEntries: 15,
    ledgerHash: '5383a450718d236e9e9f5599b28d50b4553256970d6fc5c6457e465d66bf2a67',
    requests: 21,
    requestsHash: 'fd6f77f54bc6f9ff739abf4e5abb714da3a44f46ed9c879891b75001d8a9c91a',
    methods: {placeOrder: 12, cancelByLabel: 9},
    fills: {entry: 4, stop: 3},
});
// Before T23, computed on unmodified master 5bfeecc: what `exitRules: 'legacy'` with `freshnessRules: 'legacy'` and
// `scoringRules: 'legacy'` (T21) must still give
const PRE_T23 = Object.freeze({
    ledgerEntries: 27,
    ledgerHash: 'f688c6ee257b745663c26126f373eff07b38e24a42e683a6cbef9dd54aa98c0f',
    requestsHash: '0080ebc78461b40bb25c9e1e70effeea33b71139736374a2f9d80c88a86585fd',
});

// Computed on master 92743a4 with the #179 change (2026-12-03). Run under freshnessRules 'spec' and scoringRules
// 'legacy': fewer brackets, because a zone a wick has touched is no longer fresh.
const SPEC = Object.freeze({
    barsReplayed: 5760,
    ledgerEntries: 11,
    ledgerHash: '1b454a91a3f0005648a8fa9c7076ac52e35da9cc40e33ab501c715784e5c5d7f',
    requests: 15,
    requestsHash: '18be8edb2b53cb853bd18dba9de3ec48893eda0eb8761bc73a5f05dd331da596',
    methods: {placeOrder: 9, cancelByLabel: 6},
    fills: {entry: 3, stop: 2},
});

// Computed on master 92743a4 with the #179 change (2026-12-03). Run under the defaults, freshnessRules 'spec' and
// scoringRules 'spec': the minimum score is 8 and the entry zone is the one scored.
const SPEC_SCORING = Object.freeze({
    barsReplayed: 5760,
    ledgerEntries: 7,
    ledgerHash: '2e2d9ac0256fa1be36a5538b74b74eb77e2ebc3aa1ef4da4848d8958300de72d',
    requests: 9,
    requestsHash: '8b482e9d6ad7467b5d90ced23f4ab1413e586a4addb0e71b452f52b676a5492a',
    methods: {placeOrder: 6, cancelByLabel: 3},
    fills: {entry: 2, stop: 1},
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
                params: Object.assign({}, rules, WIDE_LIMITS)});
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

describe('replay equivalence, the rules before T23', () => {
    test('exitRules legacy (T23) reproduces the pre-T23 ledger and order calls exactly', async () => {
        const s = syntheticReplay();
        const connector = new HistoricalDataConnector({instrument: s.instrument,
            timeframes: [s.timeframes.HTF, s.timeframes.ITF, s.timeframes.LTF], replayFrom: s.replayFrom,
            store: s.store});
        const spies = ['log', 'error', 'warn'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
        let legacy;
        try {
            legacy = await runBacktest({connector: connector, timeframes: s.timeframes,
                params: Object.assign({exitRules: 'legacy', freshnessRules: 'legacy', scoringRules: 'legacy'},
                    WIDE_LIMITS)});
        } finally {
            spies.forEach((spy) => spy.mockRestore());
        }
        expect(legacy.ledger).toHaveLength(PRE_T23.ledgerEntries);
        expect(legacy.ledgerHash).toBe(PRE_T23.ledgerHash);
        expect(hashJson(legacy.requests.map((r) => [r.time, r.method, r.args]))).toBe(PRE_T23.requestsHash);
    }, 120000);
});
