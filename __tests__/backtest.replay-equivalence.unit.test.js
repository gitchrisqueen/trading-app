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
 * Issue #193 changed the default queue: under `exitRules: 'spec'` a zone pair has at most one bracket queued or on the
 * exchange, and a newer decision replaces the queued one. In this replay the last entry of all three sets is the
 * newer decision for its zone pair (stop 684.5 and target 724.5 where master 426a942 placed the older one, stop 684
 * and target 726), so the three hashes moved; the counts of entries, fills and order calls did not. They were
 * regenerated on master 426a942 plus the #193 change only. PRE_T23 runs under `exitRules: 'legacy'` and did not move.
 *
 * Issue #197 changed the simulated broker: a stop placed for an entry that filled on the current bar, already at or
 * through the price that entry filled at, fills at the worse of the stop and that price, not at the stop. Only PRE_T23
 * reaches it (a legacy-rules entry filled through its stop); the three sets above did not move.
 *
 * If a later task changes a trading rule on purpose, these values move. Regenerate them on the new master with
 * the rule change and no other change, and say so in that PR.
 */

const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest, hashJson} = require('../src/backtest/runner');
const {syntheticReplay} = require('./fixtures/replay-synthetic');

// Risk limits (T24) at the widest values they accept, so none trips and the pins below measure the rules alone
const WIDE_LIMITS = Object.freeze({maxDailyLossPct: 0.2, maxDrawdownPct: 0.5, lossStreakLimit: 100});

// Computed on master 426a942 with the #193 change (2026-12-03). Run under freshnessRules 'legacy' and scoringRules
// 'legacy' (the scoring before T21).
const LEGACY = Object.freeze({
    barsReplayed: 5760,
    ledgerEntries: 15,
    ledgerHash: '5d9ca36094665e2ae4080498f85f040e95ba62d81331212b9af7edbf1de3c11c',
    requests: 21,
    requestsHash: '113b0c372d4675a31d95e6583cfb4641be92d87e3730a02f1cbfcb68c74a1f00',
    methods: {placeOrder: 12, cancelByLabel: 9},
    fills: {entry: 4, stop: 3},
});
// Before T23, computed on unmodified master 5bfeecc: what `exitRules: 'legacy'` with `freshnessRules: 'legacy'` and
// `scoringRules: 'legacy'` (T21) must still give. Regenerated on master 77a8275 plus the #197 change only (2026-12-08):
// a long entry filled below its 801.5 stop, and the stop filled on the same bar at 800.5, above the market; it now
// fills at 798 (the open less the slippage), and the next entry, sized from the lower equity, is 430 not 440. The
// ledger still has 27 entries and the run 47 order calls. Was ledgerHash f688c6ee…, requestsHash 0080ebc7….
const PRE_T23 = Object.freeze({
    ledgerEntries: 27,
    ledgerHash: 'a1e90cea386bed82876c66a1a3065c9c98a97922e997eabb818eed62d2226238',
    requestsHash: '4201b5aadcac80379f494e92ee49c254311396539b86968c0c0c8d948bc60321',
});

// Computed on master 426a942 with the #193 change (2026-12-03). Run under freshnessRules 'spec' and scoringRules
// 'legacy': fewer brackets, because a zone a wick has touched is no longer fresh.
const SPEC = Object.freeze({
    barsReplayed: 5760,
    ledgerEntries: 11,
    ledgerHash: '6ac592e12f065d3bb4fa4aff35eef38570979369d2018995e98ba0a9c3faa667',
    requests: 15,
    requestsHash: '2b7f4fd8f4e1bddfd4c089131f0bea1acd2865fb7c52dd2161103784c6b154fd',
    methods: {placeOrder: 9, cancelByLabel: 6},
    fills: {entry: 3, stop: 2},
});

// Computed on master 426a942 with the #193 change (2026-12-03). Run under the defaults, freshnessRules 'spec' and
// scoringRules 'spec': the minimum score is 8 and the entry zone is the one scored.
const SPEC_SCORING = Object.freeze({
    barsReplayed: 5760,
    ledgerEntries: 7,
    ledgerHash: 'b459368c9d1ebb1b41416e6b696ff30adae0805a1a15e175d26dda178c0417a2',
    requests: 9,
    requestsHash: 'e95c7826723610542f8c3a822dd19416b0d85024fec428dde381c716faf3399e',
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
